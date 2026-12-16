/**
 * What to ask Jupiter for, and what an exit pays. Pure: prices come from the
 * pool snapshot (or from the swaps of an earlier round), nothing is read.
 */
import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import type { CofferConfig } from "../../config";
import { KNOWN_TOKENS } from "../../config/tokens";
import { MathError } from "../../math/fixedPoint";
import { poolNavBalances } from "../../math/lpPrice";
import { rescaleWindowOnVbChange } from "../../math/maxSelloff";
import { applySlippage } from "../../math/slippage";
import { netOfTransferFee } from "../../math/transferFee";
import type { PoolInfo } from "../../types/pool";
import type { SdkErrorCode } from "../../types/result";
import { describeUnsupportedToken, isTokenTransferable } from "../../utils/extensions";
import { CofferPoolClient } from "../CofferPoolClient";
import { hasDynamicFeeHook, hookPaused, quoteTimestamp, simulatePoolSwap, swapLegOf } from "../quote-math";
import { RpcClient } from "../RpcClient";
import { buildRequestProblem, creditedOut } from "./build";
import {
  ExitQuote, fromSdkError, JupiterBuildRequest, JupiterZapInPlan, JupiterZapOutPlan, JupiterZapRequest, JupiterZapResult, JupiterZapRoute, JupiterZapSwap, ZapPoolSwap, zapErr, zapOk,
} from "./types";
import { liveSlots } from "./wallet";

const U64_MAX = (1n << 64n) - 1n;
const PRICE_SCALE = 10n ** 18n;
const BPS = 10_000n;
/** With more Jupiter swaps a first-time wallet comes close to the instruction limit. */
const MAX_SWAPS_WITH_ROOM = 2;
/** Tokens with the deepest markets first; the pool route trades through one of them when the pool has it. */
const PREFERRED_ANCHORS = [KNOWN_TOKENS.USDC.mint, KNOWN_TOKENS.SOL.mint, KNOWN_TOKENS.USDT.mint];

/** Quotes over a fixed pool state never read the chain. */
const NO_RPC = new RpcClient({ endpoint: "none", connectionFactory: () => ({}) as never });

export const toBN = (value: bigint): BN => new BN(value.toString());
export const toBig = (value: { toString(): string } | undefined | null): bigint => BigInt(value?.toString() ?? "0");
export const sumOf = (values: bigint[]): bigint => values.reduce((sum, value) => sum + value, 0n);
/** Quotes and builders over one fixed pool state. */
export const snapshotClient = (config: CofferConfig, pool: PoolInfo): CofferPoolClient => CofferPoolClient.fromSnapshot(config, pool, NO_RPC);

/** What arrives when `amount` of a slot's token is transferred, for example what a deposit of `amount` credits to the pool. Not for the output of a Jupiter swap: see `creditedOut`. */
export const afterTransferFee = (pool: PoolInfo, index: number, amount: bigint): bigint => netOfTransferFee(pool.tokens[index].transferFee, amount);

type Failure = Extract<JupiterZapResult<never>, { ok: false }>;

/** Why the pool cannot take part, before anything is asked for. Exits only need an enabled pool. */
export function poolProblem(pool: PoolInfo, needs: { deposit?: boolean; swaps?: boolean }): Failure | null {
  const fail = (message: string, code: SdkErrorCode): Failure => zapErr("pool_unavailable", message, undefined, code);
  if (pool.layoutVersion === 0) return fail("This pool must be upgraded first", "pool_layout_outdated");
  if (!pool.poolEnabled) return fail("The pool is paused", "pool_disabled");
  if (pool.lpTotalSupply.isZero()) return fail("The pool has no liquidity yet", "unsupported_pool_state");
  if (needs.swaps && !pool.swapsEnabled) return fail("Swaps in this pool are paused", "swaps_disabled");
  if (needs.swaps && hasDynamicFeeHook(pool)) return fail("The swap fee of this pool is not known in advance", "unsupported_pool_state");
  if ((needs.deposit || needs.swaps) && hookPaused(pool)) return fail("The pool is paused", "hook_rejected");
  const live = liveSlots(pool), blocked = pool.tokens.filter((t, i) => live[i] && !isTokenTransferable(t));
  if (blocked.length) return zapErr("token_unsupported", `The pool cannot move a token right now: ${blocked.map(describeUnsupportedToken).join("; ")}`);
  return null;
}

const slotOf = (pool: PoolInfo, mint: PublicKey): number | null => {
  const index = pool.tokens.findIndex((t) => t.mint.equals(mint));
  return index < 0 ? null : index;
};

/** Value of each slot in one common unit, at the pool's own spot prices: `nav * weight / virtual balance`. */
function slotValues(pool: PoolInfo): bigint[] {
  return poolNavBalances(pool).map((nav, i) => {
    const virtual = toBig(pool.tokens[i].virtualBalance);
    return nav === 0n || virtual === 0n ? 0n : (nav * BigInt(pool.tokens[i].weightBps) * PRICE_SCALE) / virtual;
  });
}

/** Slots with reserves that can be traded on Jupiter on the pool route, best first. `mint`, when the pool has it, needs no Jupiter swap at all. */
export function anchorCandidates(pool: PoolInfo, mint: PublicKey): number[] {
  const values = slotValues(pool), rank = (index: number): number => {
    const address = pool.tokens[index].mint.toBase58(), known = PREFERRED_ANCHORS.indexOf(address);
    return address === mint.toBase58() ? -1 : known < 0 ? PREFERRED_ANCHORS.length : known;
  };
  return pool.tokens.flatMap((t, index) => (t.actualBalance.isZero() ? [] : [index])).sort((a, b) => rank(a) - rank(b) || Number(values[b] - values[a]));
}

function pickAnchor(pool: PoolInfo, wanted: number | undefined, mint: PublicKey): number | Failure {
  const candidates = anchorCandidates(pool, mint);
  if (wanted !== undefined) return candidates.includes(wanted) ? wanted : zapErr("invalid_input", "anchorIndex is not a token with reserves");
  return candidates[0] ?? zapErr("pool_unavailable", "The pool has no reserves to trade with");
}

/** `amount` split by `weights`; what the division leaves goes to the largest share. */
function split(amount: bigint, weights: bigint[]): bigint[] {
  const total = sumOf(weights);
  if (total === 0n) throw new MathError("The pool has no price");
  const parts = weights.map((weight) => (amount * weight) / total);
  const largest = weights.reduce((best, weight, index) => (weight > weights[best] ? index : best), 0);
  parts[largest] += amount - sumOf(parts);
  return parts;
}

// ───────── zap in ─────────

export interface PlanJupiterZapInParams {
  pool: PoolInfo;
  user: PublicKey;
  inputMint: PublicKey;
  amountIn: bigint;
  slippageBps: number;
  maxAccounts?: number;
  /** Default `"direct"`. */
  route?: JupiterZapRoute;
  /** Route `"pool"`: the slot Jupiter buys. Default: the input token, then USDC, SOL, USDT, then the largest slot. */
  anchorIndex?: number;
  /** Swaps of an earlier round: split by the rates Jupiter really gave, not by the pool's prices. */
  previous?: JupiterZapSwap[];
  /** Venues the swaps must not use, by Jupiter's label. */
  excludeDexes?: readonly string[];
}

/**
 * Guaranteed deposit per slot, gross: the part of the input that stays as it
 * is, or what the wallet gets at the minimum of the swap. This is also the
 * ceiling of the deposit, whose own transfer fee is still to come.
 */
export function guaranteedDeposits(pool: PoolInfo, plan: Pick<JupiterZapInPlan, "inputIndex" | "allocations">, swaps: JupiterZapSwap[]): bigint[] {
  const deposits = pool.tokens.map((_, i) => (i === plan.inputIndex ? plan.allocations[i] : 0n));
  for (const { tokenIndex, leg } of swaps) deposits[tokenIndex] += creditedOut(leg, leg.minOut, pool.tokens[tokenIndex].transferFee);
  return deposits;
}

/** Input units needed per slot for equal shares of the pool, at the rates of `previous`. */
function observedWeights(pool: PoolInfo, navs: bigint[], amountIn: bigint, inputIndex: number | null, previous: JupiterZapSwap[]): bigint[] {
  return navs.map((nav, i) => {
    if (nav === 0n) return 0n;
    const swap = previous.find((s) => s.tokenIndex === i);
    if (i !== inputIndex && !swap) throw new MathError("`previous` does not cover every token");
    const spent = i === inputIndex ? amountIn : swap!.leg.request.amount;
    const deposit = i === inputIndex ? amountIn : creditedOut(swap!.leg, swap!.leg.minOut, pool.tokens[i].transferFee);
    const credited = afterTransferFee(pool, i, deposit);
    if (credited === 0n) throw new MathError("A swap pays nothing");
    return (nav * spent * PRICE_SCALE) / credited;
  });
}

/** The same before any quote: pool prices, plus the slippage a swap may lose. */
function pricedWeights(pool: PoolInfo, inputIndex: number | null, slippageBps: number): bigint[] {
  return slotValues(pool).map((value, i) => (i === inputIndex ? value : (value * BPS) / (BPS - BigInt(slippageBps))));
}

export function planJupiterZapIn(params: PlanJupiterZapInParams): JupiterZapResult<JupiterZapInPlan> {
  const { pool, user, inputMint, amountIn, slippageBps, maxAccounts, previous, excludeDexes } = params, route = params.route ?? "direct";
  const unavailable = slippageProblem(slippageBps) ?? poolProblem(pool, { deposit: true, swaps: route === "pool" });
  if (unavailable) return unavailable;
  if (typeof amountIn !== "bigint" || amountIn <= 0n || amountIn > U64_MAX) return zapErr("invalid_input", "The amount must be above zero");
  if (inputMint.equals(pool.lpMint)) return zapErr("invalid_input", "The input is the pool's own LP token");

  const live = liveSlots(pool), slot = slotOf(pool, inputMint), inputIndex = slot !== null && live[slot] ? slot : null;
  let allocations: bigint[], anchorIndex: number | null = null;
  if (route === "pool") {
    if (pool.tokens.some((t, i) => live[i] && t.actualBalance.isZero())) return zapErr("pool_unavailable", "A token of this pool cannot be bought inside the pool");
    const anchor = pickAnchor(pool, params.anchorIndex, inputMint);
    if (typeof anchor !== "number") return anchor;
    anchorIndex = anchor;
    allocations = pool.tokens.map((_, i) => (i === anchor ? amountIn : 0n));
  } else {
    try {
      allocations = split(amountIn, previous ? observedWeights(pool, poolNavBalances(pool), amountIn, inputIndex, previous) : pricedWeights(pool, inputIndex, slippageBps));
    } catch (e) {
      if (!(e instanceof MathError)) throw e;
      return zapErr("invalid_input", "The amount could not be split over the pool's tokens", e);
    }
    if (allocations.some((amount, i) => live[i] && amount === 0n)) return zapErr("amount_too_small", "The amount is too small for this pool");
  }

  const bought = allocations.flatMap((amount, tokenIndex) => (amount === 0n || tokenIndex === inputIndex ? [] : [tokenIndex]));
  // Venues chosen on chain can run more instructions than the quote and the dry run show; these zaps may have no room for that.
  const isTight = route === "pool" || bought.length > MAX_SWAPS_WITH_ROOM;
  const requests: JupiterZapRequest[] = bought.map((tokenIndex) => ({
    tokenIndex,
    request: {
      ...swapRequest(inputMint, pool.tokens[tokenIndex].mint, allocations[tokenIndex], user, slippageBps, maxAccounts),
      ...(isTight ? { dynamicSwap: false } : {}), ...(excludeDexes?.length ? { excludeDexes } : {}),
    },
  }));
  return requestsProblem(requests) ?? zapOk({ kind: "zap_in", route, pool: pool.address, user, slippageBps, inputMint, amountIn, inputIndex, anchorIndex, allocations, requests });
}

/**
 * Share of the input (0..1) that would stay in the wallet because the swaps
 * do not match the pool's ratio. Ask again with `previous` when it is high.
 */
export function zapInImbalance(pool: PoolInfo, plan: JupiterZapInPlan, swaps: JupiterZapSwap[]): number {
  if (plan.route === "pool") return 0;
  const navs = poolNavBalances(pool), deposits = guaranteedDeposits(pool, plan, swaps);
  const shares = navs.map((nav, i) => (nav === 0n ? null : Number((afterTransferFee(pool, i, deposits[i]) * PRICE_SCALE) / nav)));
  const lowest = Math.min(...shares.filter((share): share is number => share !== null));
  return shares.reduce<number>((unused, share, i) => unused + (share ? (Number(plan.allocations[i]) / Number(plan.amountIn)) * (1 - lowest / share) : 0), 0);
}

// ───────── exit and zap out ─────────

/** What burning `lpAmount` pays, and the pool after it. Follows `remove_liquidity` to the unit. */
export function quoteExit(params: { config: CofferConfig; pool: PoolInfo; lpAmount: bigint; nowSeconds?: number }): JupiterZapResult<ExitQuote> {
  const { config, pool, lpAmount, nowSeconds } = params;
  if (typeof lpAmount !== "bigint" || lpAmount <= 0n || lpAmount > U64_MAX) return zapErr("invalid_input", "The LP amount must be above zero");
  const result = snapshotClient(config, pool).quoteRemove(toBN(lpAmount), nowSeconds);
  if (!result.ok) return fromSdkError(result.error);
  const quote = result.data, tokens = pool.tokens.map((t, i) => {
    const after = toBig(quote.virtualBalancesAfter[i]), window = rescaleWindowOnVbChange(swapLegOf(t, pool).window, toBig(t.virtualBalance), after);
    const actualBalance = t.actualBalance.sub(quote.tokenOuts[i]);
    return {
      ...t, actualBalance, virtualBalance: quote.virtualBalancesAfter[i], sidelined: actualBalance.isZero(),
      surgeFeesOwed: toBN(toBig(t.surgeFeesOwed ?? pool.surgeFeesOwed?.[i]) - toBig(quote.surgeOuts[i])),
      previousSelloff: toBN(window.previousSelloff), currentSelloff: toBN(window.currentSelloff), windowStartTimestamp: toBN(window.windowStartTimestamp), selloffVbSnapshot: toBN(window.selloffVbSnapshot),
    };
  });
  const after: PoolInfo = {
    ...pool, tokens, lpTotalSupply: pool.lpTotalSupply.sub(quote.effectiveLpIn),
    surgeFeesOwed: tokens.map((t) => t.surgeFeesOwed), creatorFeesOwed: pool.creatorFeesOwed?.slice(),
  };
  return zapOk({ burnedLp: toBig(quote.effectiveLpIn), received: quote.receivedAmounts.map(toBig), withdrawFees: quote.withdrawFeeAmounts.map(toBig), after });
}

export interface PlanJupiterZapOutParams {
  config: CofferConfig;
  pool: PoolInfo;
  user: PublicKey;
  lpAmount: bigint;
  outputMint: PublicKey;
  slippageBps: number;
  maxAccounts?: number;
  /** Tolerance of the withdrawal and of swaps inside the pool, hundredths of bps. Default `slippageBps * 100`. */
  poolSlippageHundredthsBps?: number;
  /** Default `"direct"`. */
  route?: JupiterZapRoute;
  /** Route `"pool"`: the slot that swaps inside the pool pay into. Default: the output token, then USDC, SOL, USDT, then the largest slot. */
  anchorIndex?: number;
  /** Route `"pool"`: the slots to swap inside the pool; Jupiter sells the others. Default: every slot but the anchor. */
  poolSwapIndices?: number[];
  /** Slots to leave in the wallet unsold. */
  keepTokenIndices?: number[];
  nowSeconds?: number;
}

/** Error names of the pool that mean "this amount is too small to trade". */
const TOO_SMALL = /ZeroAmount|ZeroFeeAmount|AmountFullyConsumedByTransferFee/;

export function planJupiterZapOut(params: PlanJupiterZapOutParams): JupiterZapResult<JupiterZapOutPlan> {
  const { config, pool, user, lpAmount, outputMint, slippageBps, maxAccounts, nowSeconds } = params, route = params.route ?? "direct";
  const keepTokenIndices = params.keepTokenIndices ?? [], tolerance = params.poolSlippageHundredthsBps ?? slippageBps * 100;
  const unavailable = slippageProblem(slippageBps) ?? poolProblem(pool, { swaps: route === "pool" });
  if (unavailable) return unavailable;
  if (outputMint.equals(pool.lpMint)) return zapErr("invalid_input", "The output is the pool's own LP token");
  if (keepTokenIndices.some((i) => !pool.tokens[i])) return zapErr("invalid_input", "keepTokenIndices names a token the pool does not have");
  if (!Number.isInteger(tolerance) || tolerance < 0 || tolerance >= 1_000_000) return zapErr("invalid_input", "The slippage must be below 100 %");

  const exit = quoteExit({ config, pool, lpAmount, nowSeconds });
  if (!exit.ok) return exit;
  const { burnedLp, received, after } = exit.data;
  const withdrawMinimums = received.map((amount) => applySlippage(amount, tolerance));
  const outputIndex = slotOf(pool, outputMint);
  const sold = withdrawMinimums.map((amount, i) => (i === outputIndex || keepTokenIndices.includes(i) ? 0n : amount));

  let anchorIndex: number | null = null;
  const poolSwaps: ZapPoolSwap[] = [], requests: JupiterZapRequest[] = [];
  const ask = (tokenIndex: number, amount: bigint): void => { requests.push({ tokenIndex, request: swapRequest(pool.tokens[tokenIndex].mint, outputMint, amount, user, slippageBps, maxAccounts) }); };
  if (route === "direct") {
    sold.forEach((amount, i) => { if (amount > 0n) ask(i, amount); });
  } else {
    const anchor = pickAnchor(pool, params.anchorIndex, outputMint);
    if (typeof anchor !== "number") return anchor;
    if (keepTokenIndices.includes(anchor) && anchor !== outputIndex) return zapErr("invalid_input", "The token everything is swapped into cannot be kept");
    anchorIndex = anchor;
    const isInPool = (index: number): boolean => index !== anchor && (params.poolSwapIndices?.includes(index) ?? true);
    try {
      const now = quoteTimestamp(pool, nowSeconds);
      sold.forEach((amountIn, tokenInIndex) => {
        if (amountIn === 0n || !isInPool(tokenInIndex)) return;
        const quotedOut = simulatePoolSwap(after, tokenInIndex, anchor, amountIn, now, true).amountOutReceived, minOut = applySlippage(quotedOut, tolerance);
        if (minOut === 0n) throw new Error("ZeroAmount");
        poolSwaps.push({ tokenInIndex, tokenOutIndex: anchor, amountIn, quotedOut, minOut });
      });
    } catch (e) {
      const isSmall = e instanceof Error && TOO_SMALL.test(e.message);
      return zapErr(isSmall ? "amount_too_small" : "pool_unavailable", isSmall ? "The amount is too small to swap inside the pool" : "The pool does not take these swaps right now", e);
    }
    const inAnchor = withdrawMinimums[anchor] + sumOf(poolSwaps.map((swap) => swap.minOut));
    if (anchor !== outputIndex && inAnchor > 0n) ask(anchor, inAnchor);
    sold.forEach((amount, i) => { if (amount > 0n && i !== anchor && !isInPool(i)) ask(i, amount); });
  }
  if (!requests.length && !poolSwaps.length && (outputIndex === null || withdrawMinimums[outputIndex] === 0n)) return zapErr("amount_too_small", "The LP amount is too small to pay out this token");

  return requestsProblem(requests) ?? zapOk({ kind: "zap_out", route: poolSwaps.length ? "pool" : "direct", pool: pool.address, user, slippageBps, outputMint, outputIndex, anchorIndex, lpAmount, burnedLp, received, withdrawMinimums, keepTokenIndices, poolSwaps, requests });
}

/**
 * Which tokens of an exit to sell on Jupiter when at most `maxSwaps` Jupiter
 * swaps fit: those the pool itself would charge most for (fee, price impact,
 * surge). The rest is swapped inside the pool. `noRoute`: slots Jupiter does
 * not trade.
 */
export function splitZapOut(params: PlanJupiterZapOutParams & { maxSwaps: number; noRoute?: number[] }): JupiterZapResult<{ anchorIndex: number; poolSwapIndices: number[] }> {
  const { config, pool, outputMint, maxSwaps, noRoute = [], keepTokenIndices = [] } = params;
  const exit = quoteExit({ config, pool, lpAmount: params.lpAmount, nowSeconds: params.nowSeconds });
  if (!exit.ok) return exit;
  const draft = planJupiterZapOut({ ...params, route: "direct" });
  if (!draft.ok) return draft;
  const { outputIndex, withdrawMinimums } = draft.data;
  // Whatever lands in the anchor is sold on Jupiter too, unless it is the output itself.
  const anchorIndex = params.anchorIndex ?? anchorCandidates(pool, outputMint).find((index) => index === outputIndex || !(noRoute.includes(index) || keepTokenIndices.includes(index)));
  if (anchorIndex === undefined) return zapErr("no_route", "Jupiter has no route for the tokens of this pool");

  const now = quoteTimestamp(pool, params.nowSeconds);
  const costs = draft.data.requests.filter(({ tokenIndex }) => tokenIndex !== anchorIndex).map(({ tokenIndex }) => {
    try {
      const swap = simulatePoolSwap(exit.data.after, tokenIndex, anchorIndex, withdrawMinimums[tokenIndex], now);
      return { tokenIndex, isPossible: true, cost: (swap.spotOut * swap.amountIn) / swap.amountInAfterFee - swap.amountOutReceived };
    } catch {
      return { tokenIndex, isPossible: false, cost: 0n };
    }
  });
  if (costs.some(({ tokenIndex, isPossible }) => !isPossible && noRoute.includes(tokenIndex))) return zapErr("no_route", "A token of this pool can be sold neither on Jupiter nor inside the pool");
  const ranked = costs.filter(({ tokenIndex }) => !noRoute.includes(tokenIndex)).sort((a, b) => Number(a.isPossible) - Number(b.isPossible) || Number(b.cost - a.cost));
  const room = Math.max(0, maxSwaps - (anchorIndex === outputIndex ? 0 : 1)), onJupiter = ranked.slice(0, room).map(({ tokenIndex }) => tokenIndex);
  if (ranked.some(({ tokenIndex, isPossible }) => !isPossible && !onJupiter.includes(tokenIndex))) return zapErr("pool_unavailable", "The pool does not take these swaps right now");
  return zapOk({ anchorIndex, poolSwapIndices: costs.map(({ tokenIndex }) => tokenIndex).filter((index) => !onJupiter.includes(index)) });
}

// ───────── requests ─────────

const swapRequest = (inputMint: PublicKey, outputMint: PublicKey, amount: bigint, taker: PublicKey, slippageBps: number, maxAccounts?: number): JupiterBuildRequest =>
  ({ inputMint, outputMint, amount, taker, slippageBps, ...(maxAccounts === undefined ? {} : { maxAccounts }) });

const slippageProblem = (slippageBps: number): Failure | null =>
  Number.isInteger(slippageBps) && slippageBps >= 0 && slippageBps < 10_000 ? null : zapErr("invalid_input", "slippageBps must be an integer in 0..9999");

function requestsProblem(requests: JupiterZapRequest[]): Failure | null {
  const problem = requests.map(({ request }) => buildRequestProblem(request)).find((text) => text !== null);
  return problem ? zapErr("invalid_input", problem) : null;
}

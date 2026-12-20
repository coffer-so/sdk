/**
 * Quotes a Jupiter zap end to end: pool state, plan, builds, checks, wallet,
 * composition and the size check. The caller supplies `fetchBuild`, compiles
 * (`compileJupiterZap`), simulates, signs and sends.
 *
 * Builds are expensive (Jupiter limits requests per second), so a quote keeps
 * every build it got and asks again only for another amount or a lower
 * account limit.
 */
import { AccountMeta, PublicKey } from "@solana/web3.js";
import type { PoolInfo } from "../../types/pool";
import type { SdkResult } from "../../types/result";
import type { HookExtrasResolver } from "../../types/tx-v61";
import { AccountReader, MEMO_PROGRAM_ID, UnsupportedTransferProfileError } from "../../utils/transferProfile";
import type { CofferPoolClient } from "../CofferPoolClient";
import { resolveAddLiquidityExtraAccounts, resolveRemoveLiquidityExtraAccounts } from "../extra-accounts";
import { isNoRouteText, validateJupiterBuild, zapForbiddenAccounts } from "./build";
import { compileJupiterZap, hasLongRoute, HEAVY_VENUES, MAX_TRANSACTION_STEPS, needsLighterVenue, ZAP_WALLET_RESERVE_STEPS } from "./compile";
import { composeJupiterZapIn, composeJupiterZapOut } from "./compose";
import { anchorCandidates, planJupiterZapIn, planJupiterZapOut, splitZapOut, toBN, zapInImbalance } from "./plan";
import {
  FetchJupiterBuild, fromSdkError, JupiterNoRouteError, JupiterSwapLeg, JupiterZapErrorReason, JupiterZapIn, JupiterZapInPlan, JupiterZapOut, JupiterZapOutPlan, JupiterZapRequest, JupiterZapResult, JupiterZapRoute,
  JupiterZapSwap, UnwrapSol, zapErr, zapOk, ZapWallet,
} from "./types";
import { liveSlots, loadZapWallet } from "./wallet";

/**
 * Account limits per swap to try, by number of Jupiter swaps in the
 * transaction; the next one is used only when the transaction did not fit.
 * Measured on mainnet pools: more than three swaps never fit, and below 16
 * accounts most pairs have no route.
 */
const ACCOUNT_LIMITS: Readonly<Record<number, readonly number[]>> = { 1: [40, 24, 18], 2: [24, 18], 3: [18] };
/** The same next to swaps inside the pool, which take more of the transaction. */
const POOL_ROUTE_LIMITS: readonly number[] = [24, 18];
const MIXED_EXIT_LIMIT = 18;
const MAX_MIXED_SWAPS = 2;
/** Pool tokens to try as the one that Jupiter trades. */
const MAX_ANCHORS = 3;
/** Ask for new builds when more than this share of the input would stay unused. */
const MAX_IMBALANCE = 0.003;
/** What a shorter route may cost, in thousandths of the guaranteed result, when it leaves room for the checks of the wallet. */
const MAX_ROOM_COST = 5n;
/** Any 32 bytes have the size of a real blockhash. */
const PLACEHOLDER_BLOCKHASH = PublicKey.default.toBase58();

export interface JupiterZapClientParams {
  /** Client of the pool. Every quote calls its `sync()`. */
  pool: CofferPoolClient;
  fetchBuild: FetchJupiterBuild;
  /** Bytes kept free for instructions a wallet adds. Default `ZAP_WALLET_RESERVE_BYTES`. */
  walletReserve?: number;
  /** Only for pools with a native hook. */
  resolveHookExtras?: HookExtrasResolver;
}

export interface QuoteZapOptions {
  user: PublicKey;
  /** Jupiter's tolerance per swap, 0..9999. */
  slippageBps: number;
  /** Tolerance of the deposit or withdrawal and of swaps inside the pool, hundredths of bps. Default `slippageBps * 100`. */
  poolSlippageHundredthsBps?: number;
  /**
   * `"auto"` (default): `"direct"`, and `"pool"` when Jupiter has no route for
   * a token or the transaction does not fit. `"best"`: both, the higher
   * guaranteed result wins.
   */
  route?: "auto" | "best" | JupiterZapRoute;
  /** Route `"pool"`: the token that connects Jupiter and the pool. */
  anchorIndex?: number;
  /** Account limits per swap to try, largest first. */
  maxAccounts?: number[];
  /** Lookup tables of the app, on top of those of the pool and the swaps. */
  lookupTables?: PublicKey[];
  balanceGuards?: boolean;
  /** Refuse a guaranteed result below this with `price_moved`. */
  minimumAccepted?: bigint;
  signal?: AbortSignal;
}

export interface QuoteZapInParams extends QuoteZapOptions {
  inputMint: PublicKey;
  amountIn: bigint;
  spendExistingWsol?: bigint;
}

export interface QuoteZapOutParams extends QuoteZapOptions {
  lpAmount: bigint;
  outputMint: PublicKey;
  keepTokenIndices?: number[];
  unwrapSol?: UnwrapSol;
}

type Failure = Extract<JupiterZapResult<never>, { ok: false }>;
type Zap = JupiterZapIn | JupiterZapOut;

/** One quote: the pool state it is made on and what it learned about Jupiter's routes. */
interface Session {
  pool: PoolInfo;
  params: QuoteZapOptions;
  /** Key: mints, amount and routing options of the swap. */
  legs: Map<string, JupiterSwapLeg>;
  /** Pool slots that had a route, and slots that never had one. */
  hasRoute: Set<number>;
  noRoute: Set<number>;
  /** The last zap that was composed and did not fit. */
  oversized?: Zap;
}

const guaranteedBy = (zap: Zap): bigint => (zap.kind === "zap_in" ? zap.minimumLp : zap.minimumOut);

const isReason = (result: JupiterZapResult<unknown>, ...reasons: JupiterZapErrorReason[]): boolean => !result.ok && reasons.includes(result.error.reason);

export class JupiterZapClient {
  private readonly pool: CofferPoolClient;
  private readonly reader: AccountReader;

  constructor(private readonly params: JupiterZapClientParams) {
    this.pool = params.pool;
    const { rpc } = params.pool;
    const unwrap = <T>(result: SdkResult<T>): T => {
      if (!result.ok) throw result.error;
      return result.data;
    };
    // Through `RpcClient.call`, so that reads use its other endpoints and timeouts.
    this.reader = {
      getAccountInfo: async (key, commitment) => unwrap(await rpc.call((connection) => connection.getAccountInfo(key, commitment))),
      getMultipleAccountsInfo: async (keys, commitment) => unwrap(await rpc.call((connection) => connection.getMultipleAccountsInfo(keys, commitment))),
    };
  }

  /** Jupiter buys the pool's tokens, the pool mints LP for them. One transaction. */
  quoteZapIn(params: QuoteZapInParams): Promise<JupiterZapResult<JupiterZapIn>> {
    return this.quote(params, (zap) => zap.minimumLp, (session) => this.directZapIn(session, params), (session) => this.poolZapIn(session, params));
  }

  /** The pool pays out its tokens, Jupiter sells them for `outputMint`. One transaction. */
  quoteZapOut(params: QuoteZapOutParams): Promise<JupiterZapResult<JupiterZapOut>> {
    return this.quote(params, (zap) => zap.minimumOut, (session) => this.directZapOut(session, params), (session) => this.poolZapOut(session, params));
  }

  // ───────── choice of the route ─────────

  private async quote<Z extends Zap>(
    params: QuoteZapOptions, guaranteed: (zap: Z) => bigint, direct: (session: Session) => Promise<JupiterZapResult<Z>>, viaPool: (session: Session) => Promise<JupiterZapResult<Z>>
  ): Promise<JupiterZapResult<Z>> {
    const { route = "auto", signal, minimumAccepted } = params, synced = await this.pool.sync();
    if (!synced.ok) return fromSdkError(synced.error, "rpc_failed");
    const session: Session = { pool: synced.data, params, legs: new Map(), hasRoute: new Set(), noRoute: new Set() };

    let result = route === "pool" ? await viaPool(session) : await direct(session);
    if ((route === "auto" && isReason(result, "no_route", "too_large")) || (route === "best" && !isReason(result, "aborted"))) {
      const other = await viaPool(session);
      // Two failures: an outage or a missing route says more than "does not fit".
      const isBetter = result.ok ? other.ok && guaranteed(other.data) > guaranteed(result.data) : !isReason(other, "too_large", "pool_unavailable");
      if (isBetter) result = other;
    }
    if (signal?.aborted) return abortedQuote();
    if (result.ok && minimumAccepted !== undefined && guaranteed(result.data) < minimumAccepted) return zapErr("price_moved", "The price moved: the guaranteed amount is now lower than the one you saw");
    return result;
  }

  // ───────── zap in ─────────

  private async directZapIn(session: Session, params: QuoteZapInParams): Promise<JupiterZapResult<JupiterZapIn>> {
    const { pool } = session, { user, inputMint, amountIn, slippageBps } = params;
    let previous: JupiterZapSwap[] | undefined;
    const plan = (maxAccounts?: number): JupiterZapResult<JupiterZapInPlan> => planJupiterZapIn({ pool, user, inputMint, amountIn, slippageBps, maxAccounts, previous });
    return this.fit(session, plan, async (first) => {
      let current = first, swaps = await this.fetchSwaps(session, first.requests);
      if (swaps.ok && zapInImbalance(pool, first, swaps.data) > MAX_IMBALANCE) {
        previous = swaps.data;
        const second = plan(first.requests[0]?.request.maxAccounts);
        if (!second.ok) return second;
        current = second.data;
        swaps = await this.fetchSwaps(session, current.requests);
      }
      if (!swaps.ok) return swaps;
      previous = swaps.data;
      return this.composeZapIn(session, params, current, swaps.data);
    });
  }

  private async poolZapIn(session: Session, params: QuoteZapInParams): Promise<JupiterZapResult<JupiterZapIn>> {
    const { pool } = session, { user, inputMint, amountIn, slippageBps } = params;
    const anchors = params.anchorIndex === undefined ? anchorCandidates(pool, inputMint).filter((index) => !session.noRoute.has(index)).slice(0, MAX_ANCHORS) : [params.anchorIndex];
    let result: JupiterZapResult<JupiterZapIn> = zapErr("no_route", "Jupiter has no route for the tokens of this pool");
    for (const anchorIndex of anchors) {
      const plan = (maxAccounts?: number, excludeDexes?: readonly string[]) => planJupiterZapIn({ pool, user, inputMint, amountIn, slippageBps, maxAccounts, route: "pool", anchorIndex, excludeDexes });
      const attempt = async (planned: JupiterZapInPlan): Promise<JupiterZapResult<JupiterZapIn>> => {
        const swaps = await this.fetchSwaps(session, planned.requests);
        return swaps.ok ? this.composeZapIn(session, params, planned, swaps.data) : swaps;
      };
      let isLighterTried = false;
      result = await this.fit(session, plan, async (planned) => {
        const usual = await attempt(planned);
        if (isLighterTried || !isReason(usual, "too_large") || !session.oversized || !needsLighterVenue(session.oversized)) return usual;
        isLighterTried = true;
        const limits = params.maxAccounts?.length ? params.maxAccounts : POOL_ROUTE_LIMITS, lighterPlan = plan(limits[limits.length - 1], HEAVY_VENUES);
        const lighter = lighterPlan.ok ? await attempt(lighterPlan.data) : lighterPlan;
        // An outage says more than "does not fit"; a missing route does not.
        return isReason(lighter, "no_route", "too_large") ? usual : lighter;
      }, () => POOL_ROUTE_LIMITS);
      if (!isReason(result, "no_route")) return result;
    }
    return result;
  }

  private composeZapIn(session: Session, params: QuoteZapInParams, plan: JupiterZapInPlan, swaps: JupiterZapSwap[]): Promise<JupiterZapResult<JupiterZapIn>> {
    const { pool } = session, { config } = this.pool, { user, poolSlippageHundredthsBps, spendExistingWsol, balanceGuards } = params, { resolveHookExtras } = this.params;
    return this.finish(
      session, swaps,
      (wallet, extraAccounts) => composeJupiterZapIn({ config, pool, plan, swaps, wallet, poolSlippageHundredthsBps, spendExistingWsol, balanceGuards, resolveHookExtras, extraAccounts }),
      (zap) => resolveAddLiquidityExtraAccounts(this.reader, pool, { user, tokenAmounts: zap.depositAmounts.map(toBN) })
    );
  }

  // ───────── zap out ─────────

  private async directZapOut(session: Session, params: QuoteZapOutParams): Promise<JupiterZapResult<JupiterZapOut>> {
    return this.fit(session, (maxAccounts) => this.planZapOut(session, params, { maxAccounts }), async (plan) => {
      const swaps = await this.fetchSwaps(session, plan.requests);
      return swaps.ok ? this.composeZapOut(session, params, plan, swaps.data) : swaps;
    });
  }

  /**
   * Some swaps inside the pool, the rest on Jupiter: those the pool would
   * charge most for. With every step that does not fit, one more goes into
   * the pool. Route `"pool"` starts with all of them there.
   */
  private async poolZapOut(session: Session, params: QuoteZapOutParams): Promise<JupiterZapResult<JupiterZapOut>> {
    const { pool, noRoute } = session, { config } = this.pool, { user, lpAmount, outputMint, slippageBps, poolSlippageHundredthsBps, keepTokenIndices, anchorIndex, route } = params;
    // An output the pool does not have always needs the swap of the anchor.
    const fewest = pool.tokens.some((t) => t.mint.equals(outputMint)) ? 0 : 1, limit = params.maxAccounts?.[params.maxAccounts.length - 1] ?? MIXED_EXIT_LIMIT;
    let best: JupiterZapResult<JupiterZapOut> | undefined, isLargerFine = true;
    for (let maxSwaps = route === "pool" ? fewest : MAX_MIXED_SWAPS; maxSwaps >= fewest; ) {
      const split = splitZapOut({ config, pool, user, lpAmount, outputMint, slippageBps, poolSlippageHundredthsBps, keepTokenIndices, anchorIndex, maxSwaps, noRoute: [...noRoute] });
      const plan = split.ok ? this.planZapOut(session, params, { ...split.data, maxAccounts: limit }) : split;
      if (!plan.ok) return best ?? plan;
      const known = noRoute.size, swaps = await this.fetchSwaps(session, plan.data.requests, isLargerFine);
      const result = swaps.ok ? await this.composeZapOut(session, params, plan.data, swaps.data) : swaps;
      if (result.ok ? route !== "best" : !isReason(result, "no_route", "too_large")) return best?.ok ? best : result;
      if (!best?.ok || (result.ok && result.data.minimumOut > best.data.minimumOut)) best = result;
      if (noRoute.size > known) continue; // That token goes into the pool now.
      if (isReason(result, "too_large") && swaps.ok && swaps.data.some(({ leg }) => leg.request.maxAccounts! > limit)) isLargerFine = false;
      else maxSwaps = Math.min(maxSwaps, plan.data.requests.length) - 1;
    }
    return best!;
  }

  private planZapOut(session: Session, params: QuoteZapOutParams, options: { maxAccounts?: number; anchorIndex?: number; poolSwapIndices?: number[] }): JupiterZapResult<JupiterZapOutPlan> {
    const { user, lpAmount, outputMint, slippageBps, poolSlippageHundredthsBps, keepTokenIndices } = params;
    return planJupiterZapOut({ config: this.pool.config, pool: session.pool, user, lpAmount, outputMint, slippageBps, poolSlippageHundredthsBps, keepTokenIndices, route: options.poolSwapIndices ? "pool" : "direct", ...options });
  }

  private composeZapOut(session: Session, params: QuoteZapOutParams, plan: JupiterZapOutPlan, swaps: JupiterZapSwap[]): Promise<JupiterZapResult<JupiterZapOut>> {
    const { pool } = session, { config } = this.pool, { user, unwrapSol, balanceGuards } = params, { resolveHookExtras } = this.params;
    return this.finish(
      session, swaps,
      (wallet, extraAccounts) => composeJupiterZapOut({ config, pool, plan, swaps, wallet, unwrapSol, balanceGuards, resolveHookExtras, extraAccounts }),
      (zap) => resolveRemoveLiquidityExtraAccounts(this.reader, pool, { user, lpAmount: toBN(zap.lpAmount) })
    );
  }

  // ───────── shared steps ─────────

  /**
   * Lower the account limit of the swaps until the transaction fits. One that
   * fits but has no step left for the wallet is kept, and gives way to a
   * shorter route that pays about the same.
   */
  private async fit<P extends { requests: JupiterZapRequest[] }, Z extends Zap>(
    session: Session, plan: (maxAccounts?: number) => JupiterZapResult<P>, attempt: (plan: P) => Promise<JupiterZapResult<Z>>, limitsFor: (count: number) => readonly number[] | undefined = (count) => ACCOUNT_LIMITS[count]
  ): Promise<JupiterZapResult<Z>> {
    const draft = plan();
    if (!draft.ok) return draft;
    const count = draft.data.requests.length;
    if (count === 0) return attempt(draft.data);
    const limits = session.params.maxAccounts?.length ? session.params.maxAccounts : limitsFor(count);
    if (!limits) return zapErr("too_large", `This zap does not fit in one transaction (${count} swaps)`);
    let tooLarge: Failure | undefined, crowded: Extract<JupiterZapResult<Z>, { ok: true }> | undefined;
    for (const maxAccounts of limits) {
      // Under this limit Jupiter would find the same routes again.
      if (crowded?.data.swaps.every(({ leg }) => leg.instruction.keys.length <= maxAccounts)) continue;
      const limited = plan(maxAccounts);
      if (!limited.ok) return crowded ?? limited;
      const result = await attempt(limited.data);
      if (crowded) {
        if (result.ok && !this.isCrowded(result.data) && this.isWorthIt(session, result.data, crowded.data)) return result;
        if (!result.ok && !isReason(result, "too_large")) return crowded;
        continue;
      }
      if (result.ok && this.isCrowded(result.data)) {
        crowded = result;
        continue;
      }
      // "No route" under a lower limit says only that the route that exists does not fit.
      if (!isReason(result, "too_large")) return tooLarge && isReason(result, "no_route") ? tooLarge : result;
      tooLarge = result as Failure;
    }
    return crowded ?? tooLarge!;
  }

  /** The checks a wallet adds may not fit any more, and another route could change that. */
  private isCrowded(zap: Zap): boolean {
    const compiled = this.compile(zap);
    return compiled.ok && compiled.data.steps + ZAP_WALLET_RESERVE_STEPS > MAX_TRANSACTION_STEPS && hasLongRoute(zap);
  }

  private isWorthIt({ params: { minimumAccepted = 0n } }: Session, shorter: Zap, crowded: Zap): boolean {
    const minimum = guaranteedBy(shorter);
    return minimum >= minimumAccepted && minimum * 1_000n >= guaranteedBy(crowded) * (1_000n - MAX_ROOM_COST);
  }

  private compile(zap: Zap): ReturnType<typeof compileJupiterZap> {
    return compileJupiterZap({ zap, blockhash: PLACEHOLDER_BLOCKHASH, computeUnitPriceMicroLamports: 1, walletReserve: this.params.walletReserve });
  }

  /** Builds for `requests`, checked. A build this quote already has is used again; one that was asked for with a higher account limit only when `isLargerFine`. */
  private async fetchSwaps({ pool, params: { signal }, legs, hasRoute, noRoute }: Session, requests: JupiterZapRequest[], isLargerFine = false): Promise<JupiterZapResult<JupiterZapSwap[]>> {
    if (signal?.aborted) return abortedQuote();
    const forbidden = zapForbiddenAccounts(pool);
    const answers = await Promise.all(requests.map(async ({ tokenIndex, request }): Promise<JupiterZapResult<JupiterZapSwap>> => {
      const id = `${request.inputMint.toBase58()}:${request.outputMint.toBase58()}:${request.amount}:${request.dynamicSwap}:${request.excludeDexes}`, known = legs.get(id);
      if (known && (isLargerFine || known.request.maxAccounts! <= request.maxAccounts!)) return zapOk({ tokenIndex, leg: known });
      let reply: unknown;
      try {
        reply = await this.params.fetchBuild(request, signal);
      } catch (e) {
        if (!isNoRoute(e)) return zapErr("build_failed", "The swap route could not be loaded", e);
        reply = { error: "No routes found" };
      }
      const leg = validateJupiterBuild(reply, request, { forbidden });
      // After a route with more accounts, "no route" is about the limit, not the token.
      if (isReason(leg, "no_route") && !hasRoute.has(tokenIndex)) noRoute.add(tokenIndex);
      if (!leg.ok) return leg;
      legs.set(id, leg.data);
      hasRoute.add(tokenIndex);
      return zapOk({ tokenIndex, leg: leg.data });
    }));
    if (signal?.aborted) return abortedQuote();
    const swaps: JupiterZapSwap[] = [], failures: Failure[] = [];
    for (const answer of answers) {
      if (answer.ok) swaps.push(answer.data);
      else failures.push(answer);
    }
    // An outage or a refused reply says more than a missing route.
    return failures.find(({ error }) => error.reason !== "no_route") ?? failures[0] ?? zapOk(swaps);
  }

  /** Wallet, composition, Token-2022 extras and the size check. */
  private async finish<Z extends Zap>(
    session: Session, swaps: JupiterZapSwap[], compose: (wallet: ZapWallet, extraAccounts: AccountMeta[]) => JupiterZapResult<Z>, hookTail: (zap: Z) => Promise<AccountMeta[]>
  ): Promise<JupiterZapResult<Z>> {
    const { pool, params } = session, wallet = await loadZapWallet(this.reader, { pool, user: params.user, swaps, lookupTables: params.lookupTables });
    if (!wallet.ok) return wallet;
    if (params.signal?.aborted) return abortedQuote();
    const draft = compose(wallet.data, []);
    if (!draft.ok) return draft;
    const tail = await this.transferTail(pool, draft.data, wallet.data, hookTail);
    if (!tail.ok) return tail;
    const zap = tail.data.length ? compose(wallet.data, tail.data) : draft;
    if (!zap.ok) return zap;
    const compiled = this.compile(zap.data);
    if (compiled.ok) return zap;
    session.oversized = zap.data;
    return compiled;
  }

  /** Extra accounts for Token-2022 transfer hooks and memos; empty for almost every pool, then nothing is read. */
  private async transferTail<Z extends Zap>(pool: PoolInfo, zap: Z, wallet: ZapWallet, hookTail: (zap: Z) => Promise<AccountMeta[]>): Promise<JupiterZapResult<AccountMeta[]>> {
    const live = liveSlots(pool), hasHook = pool.tokens.some((t, i) => live[i] && t.transferHookProgram);
    if (hasHook && zap.route === "pool") return zapErr("token_unsupported", "A token of this pool needs extra accounts for swaps inside the pool");
    try {
      const tail = hasHook ? await hookTail(zap) : [];
      const paysWallet = zap.kind === "zap_out" || zap.route === "pool";
      const needsMemo = paysWallet && wallet.memoAccounts.size > 0 && !tail.some((meta) => meta.pubkey.equals(MEMO_PROGRAM_ID));
      return zapOk(needsMemo ? [...tail, { pubkey: MEMO_PROGRAM_ID, isSigner: false, isWritable: false }] : tail);
    } catch (e) {
      return e instanceof UnsupportedTransferProfileError ? zapErr("token_unsupported", "A token of this pool needs something this transaction cannot supply", e) : zapErr("rpc_failed", "Could not read the accounts of a transfer hook", e);
    }
  }
}

const abortedQuote = (): Failure => zapErr("aborted", "The quote was cancelled");

/** `JupiterNoRouteError`, or an HTTP error whose message or body carries Jupiter's "no route" text. */
function isNoRoute(e: unknown): boolean {
  if (e instanceof JupiterNoRouteError) return true;
  const error = e as { message?: unknown; body?: unknown; response?: { data?: unknown } } | null;
  const bodies = [error?.body, error?.response?.data].map((body) => body as { error?: unknown; message?: unknown } | null | undefined);
  return [error?.message, ...bodies.flatMap((body) => [body?.error, body?.message])].some((text) => typeof text === "string" && isNoRouteText(text));
}

/**
 * Puts checked Jupiter swaps and the pool instruction into one transaction.
 * Pure: the wallet state comes from `loadZapWallet`.
 *
 * One rule holds everywhere: a step spends at most what the step before it
 * guarantees on chain. Earlier balances of the wallet are never an input; the
 * surplus stays in the wallet and is reported as `leftovers`.
 *
 *   zap in    wrap SOL, swaps, add_liquidity(ceilings = swap minimums, minimum LP)
 *   zap out   remove_liquidity(minimums), swaps of exactly those minimums, unwrap SOL
 */
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction, createAssociatedTokenAccountInstruction, createCloseAccountInstruction, createSyncNativeInstruction, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import type { CofferConfig } from "../../config";
import { DepositRoundingLossError } from "../../math/liquidityRounding";
import { pricedLpSupplyOf } from "../../math/lpTransferFee";
import { assertZapDepositRoundingLoss, QuotePool, quoteZap, SimError } from "../../math/planner";
import { applySlippage } from "../../math/slippage";
import { netOfTransferFee } from "../../math/transferFee";
import type { PoolInfo } from "../../types/pool";
import type { HookOp } from "../../types/tx-v61";
import { resolveHookSlice } from "../../utils/hooks";
import { quoteTimestamp, swapLegOf } from "../quote-math";
import { buildAddLiquidityIx, buildRemoveLiquidityIx, buildSwapIx, buildSwapRouteJoinV1Ix, SWAP_ROUTE_JOIN_HEAP_FRAME_BYTES } from "../tx-builders";
import { swapLegProblem, zapForbiddenAccounts } from "./build";
import { afterTransferFee, guaranteedDeposits, poolProblem, snapshotClient, sumOf, toBig, toBN } from "./plan";
import {
  ComposeZapOptions, fromSdkError, JupiterZapBase, JupiterZapIn, JupiterZapInPlan, JupiterZapOut, JupiterZapOutPlan, JupiterZapResult, JupiterZapSwap, UnwrapSol, ZapBalanceFloor, ZapLeftover,
  ZapTokenAccount, ZapTokenAccountState, ZapWallet, zapErr, zapOk,
} from "./types";
import { liveSlots, lpAccountOf, tokenAccountOf } from "./wallet";

const LIGHTHOUSE_PROGRAM_ID = new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");
/** The largest heap the runtime gives; it costs a few compute units. Extensions and hooks can pass the default 32 KiB. */
const EXTENDED_HEAP_BYTES = 256 * 1024;

type Failure = Extract<JupiterZapResult<never>, { ok: false }>;
/** Carries a failure out of the steps below; `guarded` turns it back into a result. */
class Stop extends Error {
  constructor(readonly failure: Failure) { super(failure.error.humanMessage); }
}
const stop = (failure: Failure): never => { throw new Stop(failure); };

function guarded<T>(compose: () => T): JupiterZapResult<T> {
  try {
    return zapOk(compose());
  } catch (e) {
    if (e instanceof Stop) return e.failure;
    if (e instanceof DepositRoundingLossError) return zapErr("amount_too_small", "The amount is too small: rounding would cost more than the allowed slippage", e, "deposit_rounding_loss");
    if (e instanceof SimError && /TooSmall|Incomplete/.test(e.code)) return zapErr("amount_too_small", "The amount is too small for this pool", e);
    // Builders and the pool math throw plain errors with the program's error name; it stays in `cause`.
    return zapErr("pool_unavailable", "The pool does not take this right now", e);
  }
}

/** Lighthouse `AssertTokenAccount`: `account` holds at least `minimum`, or the whole transaction fails. */
export function buildTokenBalanceGuardIx(account: PublicKey, minimum: bigint): TransactionInstruction {
  if (minimum < 0n || minimum > (1n << 64n) - 1n) throw new Error("The guarded balance must fit u64");
  const data = Buffer.alloc(12);
  data[0] = 9; // AssertTokenAccount
  data[1] = 0; // LogLevel::Silent
  data[2] = 2; // Amount
  data.writeBigUInt64LE(minimum, 3);
  data[11] = 4; // >=
  return new TransactionInstruction({ programId: LIGHTHOUSE_PROGRAM_ID, keys: [{ pubkey: account, isSigner: false, isWritable: false }], data });
}

// ───────── shared steps ─────────

type Plan = JupiterZapInPlan | JupiterZapOutPlan;
interface Context { config: CofferConfig; pool: PoolInfo; plan: Plan; swaps: JupiterZapSwap[]; wallet: ZapWallet; options: ComposeZapOptions }

/** The swaps answer exactly the plan's requests, and nothing about them changed since they were checked. */
function checkInputs({ pool, plan, swaps, wallet }: Context): void {
  if (!plan.pool.equals(pool.address)) stop(zapErr("invalid_input", "The plan belongs to another pool"));
  if (!plan.user.equals(wallet.user)) stop(zapErr("invalid_input", "The wallet changed; get a new quote"));
  const forbidden = zapForbiddenAccounts(pool);
  const matches = swaps.length === plan.requests.length && plan.requests.every(({ tokenIndex, request }, i) => {
    const swap = swaps[i], given = swap.leg.request;
    return swap.tokenIndex === tokenIndex && given.inputMint.equals(request.inputMint) && given.outputMint.equals(request.outputMint) && given.amount === request.amount && given.taker.equals(request.taker) && given.slippageBps === request.slippageBps;
  });
  if (!matches) stop(zapErr("invalid_input", "The swaps do not answer the plan's requests"));
  for (const { leg } of swaps) {
    const problem = swapLegProblem(leg, forbidden);
    if (problem) stop(zapErr("build_rejected", `The Jupiter route was refused: ${problem}`));
  }
}

function stateOf(wallet: ZapWallet, account: ZapTokenAccount): ZapTokenAccountState {
  return wallet.accounts.get(account.address.toBase58()) ?? stop(zapErr("invalid_input", "The wallet was loaded for other swaps; call loadZapWallet again"));
}

const isNative = (account: ZapTokenAccount): boolean => account.mint.equals(NATIVE_MINT) && account.tokenProgram.equals(TOKEN_PROGRAM_ID);

/** Slice of a native pool hook for `op`; `undefined` without an active hook. */
function hookSlice({ config, pool, wallet, options }: Context, op: HookOp) {
  if (!pool.hook?.active) return undefined;
  if (!options.resolveHookExtras) return stop(zapErr("pool_unavailable", "This pool has a hook whose accounts are not known", undefined, "hook_rejected"));
  return resolveHookSlice(config, pool, wallet.user, op, options.resolveHookExtras);
}

/** Heap for the pool instructions: extensions and hooks need more, the pool route always 64 KiB. */
function heapFrame({ pool, plan, options }: Context): number | null {
  const isExtended = [pool.lpTokenProgram, ...pool.tokens.map((t) => t.tokenProgram)].some((program) => program?.equals(TOKEN_2022_PROGRAM_ID)) || !!pool.hook?.active || !!options.extraAccounts?.length;
  return isExtended ? EXTENDED_HEAP_BYTES : plan.route === "pool" && plan.kind === "zap_in" ? SWAP_ROUTE_JOIN_HEAP_FRAME_BYTES : null;
}

interface Movement {
  /** Accounts that must exist when the swaps and the pool instruction run. */
  needed: ZapTokenAccount[];
  instructions: TransactionInstruction[];
  wrapLamports: bigint;
  /** Close a wSOL account the wallet already had. */
  closeExistingWsol: boolean;
  /** Keep a wSOL account this transaction opens. */
  keepNewWsol: boolean;
  /** Least balance afterwards, for accounts where that is not the earlier balance. Key: base58 address. */
  minimums: Map<string, bigint>;
  leftovers: Array<Omit<ZapLeftover, "asNative">>;
}

/** Opens and closes accounts, wraps SOL, adds the balance checks. Returns the common part and whether wSOL ends as native SOL. */
function finish(context: Context, move: Movement): { base: Omit<JupiterZapBase, "wallet">; requiredLamports: bigint; unwraps: boolean } {
  const { pool, plan, swaps, wallet, options } = context, { user } = wallet;
  const needed = [...new Map(move.needed.map((account) => [account.address.toBase58(), stateOf(wallet, account)])).values()];
  const missing = needed.filter((account) => !account.exists), wsol = needed.find(isNative);
  const unwraps = !!wsol && (wsol.exists ? move.closeExistingWsol && wsol.canClose : !move.keepNewWsol);

  const setup = missing.map((account) =>
    // Fails when the account appeared in the meantime: an account this transaction closes must be one it opened.
    (account === wsol && unwraps ? createAssociatedTokenAccountInstruction : createAssociatedTokenAccountIdempotentInstruction)(user, account.address, user, account.mint, account.tokenProgram)
  );
  if (move.wrapLamports > 0n) {
    const address = tokenAccountOf(user, NATIVE_MINT, TOKEN_PROGRAM_ID).address;
    setup.push(SystemProgram.transfer({ fromPubkey: user, toPubkey: address, lamports: move.wrapLamports }), createSyncNativeInstruction(address));
  }

  // Only accounts a Jupiter route can write need a check; the pool program moves exactly what its instruction says.
  const writable = new Set(swaps.flatMap(({ leg }) => leg.instruction.keys.filter((meta) => meta.isWritable).map((meta) => meta.pubkey.toBase58())));
  const floors = [...wallet.accounts.values()].map((account): ZapBalanceFloor => {
    const address = account.address.toBase58(), minimum = move.minimums.get(address) ?? account.amount;
    return { account: account.address, mint: account.mint, before: account.amount, minimum: minimum > 0n ? minimum : 0n, guarded: options.balanceGuards !== false && account.amount > 0n && minimum > 0n && writable.has(address) };
  });
  const closes = (floor: ZapBalanceFloor): boolean => unwraps && floor.account.equals(wsol!.address);
  const cleanup = floors.filter((floor) => floor.guarded).map((floor) => buildTokenBalanceGuardIx(floor.account, floor.minimum));
  if (unwraps) cleanup.push(createCloseAccountInstruction(wsol!.address, user, user));

  const rentOf = (accounts: ZapTokenAccountState[]): bigint => sumOf(accounts.map((account) => account.rentLamports));
  const prices = swaps.flatMap(({ leg }) => leg.computeUnitPriceMicroLamports ?? []);
  return {
    unwraps,
    requiredLamports: move.wrapLamports + rentOf(missing),
    base: {
      route: plan.route, pool: pool.address, user, setup, instructions: move.instructions, cleanup,
      lookupTables: wallet.lookupTables, heapFrameBytes: heapFrame(context), swaps,
      leftovers: move.leftovers.filter(({ expected, minimum }) => expected > 0n || minimum > 0n).map((leftover) => ({ ...leftover, asNative: unwraps && leftover.mint.equals(NATIVE_MINT) })),
      balanceFloors: floors.filter((floor) => !closes(floor)),
      wrapLamports: move.wrapLamports,
      rentLamports: rentOf(missing.filter((account) => !(account === wsol && unwraps))),
      createdAccounts: missing.map(({ address, owner, mint, tokenProgram }) => ({ address, owner, mint, tokenProgram })),
      hasDynamicSwap: swaps.some(({ leg }) => leg.hasDynamicSwap),
      suggestedComputeUnitPrice: prices.length ? prices.reduce((high, price) => (price > high ? price : high)) : null,
      quotedAt: options.nowSeconds ?? pool.chainTimestamp ?? 0,
    },
  };
}

// ───────── zap in ─────────

export interface ComposeJupiterZapInParams extends ComposeZapOptions {
  config: CofferConfig;
  /** The snapshot the plan was made on. */
  pool: PoolInfo;
  plan: JupiterZapInPlan;
  swaps: JupiterZapSwap[];
  wallet: ZapWallet;
  /** Tolerance on the LP minted, hundredths of bps. Default: the plan's `slippageBps * 100`. */
  poolSlippageHundredthsBps?: number;
  /** SOL input: take this much from the wSOL account the wallet already has and wrap the rest. Default 0. */
  spendExistingWsol?: bigint;
}

interface Deposit { instruction: TransactionInstruction; ceilings: bigint[]; amounts: bigint[]; estimatedLp: bigint; minimumLp: bigint; leftovers: Array<Omit<ZapLeftover, "asNative">> }

/** `add_liquidity` of the swap minimums. */
function joinDeposit(context: Context, plan: JupiterZapInPlan, ceilings: bigint[], slippage: number): Deposit {
  const { config, pool, swaps, wallet, options } = context, tokenAmounts = ceilings.map(toBN);
  const quote = snapshotClient(config, pool).quoteAddLiquidity(tokenAmounts, slippage, options.nowSeconds);
  if (!quote.ok) return stop(fromSdkError(quote.error));
  const { chargedAmounts, lpOut, minimumLpAmount } = quote.data, amounts = chargedAmounts.map(toBig);
  return {
    instruction: buildAddLiquidityIx(config, pool, { user: wallet.user, tokenAmounts, minimumLpAmount, slippageHundredthsBps: slippage, hookAccounts: hookSlice(context, "add"), extraAccounts: options.extraAccounts }),
    ceilings, amounts, estimatedLp: toBig(lpOut), minimumLp: toBig(minimumLpAmount),
    leftovers: pool.tokens.map(({ mint }, i) => {
      const swap = swaps.find((s) => s.tokenIndex === i), brought = swap ? afterTransferFee(pool, i, swap.leg.quotedOut) : 0n;
      return { mint, tokenIndex: i, minimum: ceilings[i] - amounts[i], expected: brought + (i === plan.inputIndex ? plan.allocations[i] : 0n) - amounts[i] };
    }),
  };
}

/** `swap_route_join_v1` of the anchor token. The pool never pays more into the deposit than its own swaps gave. */
function routeDeposit(context: Context, plan: JupiterZapInPlan, ceilings: bigint[], slippage: number): Deposit {
  const { config, pool, swaps, wallet, options } = context, anchor = plan.anchorIndex!, now = quoteTimestamp(pool, options.nowSeconds);
  const quotePool: QuotePool = {
    tokens: pool.tokens.map((t) => swapLegOf(t, pool)), lpSupply: pricedLpSupplyOf(pool, now), swapFeeRate: pool.swapFeeRate, protocolFeeRate: pool.protocolFeeRate,
    creatorFeeBps: pool.creatorFeeBps, depositFeeBps: pool.depositFeeBps, now,
  };
  const zap = quoteZap(quotePool, anchor, ceilings[anchor]);
  assertZapDepositRoundingLoss(quotePool, zap, slippage);
  const floor = applySlippage(zap.lp, slippage), minimumLp = floor > 0n ? floor : 1n;
  const surplus = swaps.length ? afterTransferFee(pool, anchor, swaps[0].leg.quotedOut) - ceilings[anchor] : 0n;
  return {
    instruction: buildSwapRouteJoinV1Ix(config, pool, { user: wallet.user, tokenInIndex: anchor, allocations: zap.allocations.map(toBN), minimumLpAmount: toBN(minimumLp), hookAccounts: hookSlice(context, "add"), extraAccounts: options.extraAccounts }),
    ceilings, amounts: zap.depositedGross, estimatedLp: zap.lp, minimumLp,
    // The swaps inside the pool have no minimum of their own, so nothing but the LP is guaranteed here.
    leftovers: pool.tokens.map(({ mint }, i) => ({ mint, tokenIndex: i, minimum: 0n, expected: zap.dust[i] + (i === anchor ? surplus : 0n) })),
  };
}

export function composeJupiterZapIn(params: ComposeJupiterZapInParams): JupiterZapResult<JupiterZapIn> {
  return guarded(() => {
    const { config, pool, plan, swaps, wallet, spendExistingWsol = 0n } = params, { user } = wallet;
    const context: Context = { config, pool, plan, swaps, wallet, options: params };
    const unavailable = poolProblem(pool, { deposit: true, swaps: plan.route === "pool" });
    if (unavailable) return stop(unavailable);
    checkInputs(context);

    const live = liveSlots(pool), isSol = plan.inputMint.equals(NATIVE_MINT);
    const ownInput = plan.inputIndex === null ? null : pool.tokens[plan.inputIndex];
    const input = tokenAccountOf(user, plan.inputMint, ownInput?.tokenProgram ?? swaps[0].leg.inputTokenProgram), inputState = stateOf(wallet, input);
    if (spendExistingWsol < 0n || spendExistingWsol > plan.amountIn || (spendExistingWsol > 0n && (!isSol || spendExistingWsol > inputState.amount))) return stop(zapErr("invalid_input", "spendExistingWsol is above the wSOL of the wallet or above the amount"));

    const slippage = params.poolSlippageHundredthsBps ?? plan.slippageBps * 100;
    if (!Number.isInteger(slippage) || slippage < 0 || slippage >= 1_000_000) return stop(zapErr("invalid_input", "The slippage must be below 100 %"));
    const deposit = (plan.route === "pool" ? routeDeposit : joinDeposit)(context, plan, guaranteedDeposits(pool, plan, swaps), slippage);
    const lp = lpAccountOf(pool, user), spent = isSol ? spendExistingWsol : plan.amountIn;
    const accounts = [lp, ...pool.tokens.filter((_, i) => live[i]).map((t) => tokenAccountOf(user, t.mint, t.tokenProgram)), ...swaps.flatMap(({ leg }) => leg.tokenAccounts)];
    const { base, requiredLamports } = finish(context, {
      // A missing input account means the wallet has none of the token; opening it would not help.
      needed: [...accounts.filter((account) => !account.address.equals(input.address)), ...(isSol || inputState.exists ? [input] : [])],
      instructions: [...swaps.map(({ leg }) => leg.instruction), deposit.instruction],
      wrapLamports: isSol ? plan.amountIn - spendExistingWsol : 0n,
      closeExistingWsol: false, keepNewWsol: false,
      minimums: new Map([[input.address.toBase58(), inputState.amount - spent], [lp.address.toBase58(), stateOf(wallet, lp).amount + deposit.minimumLp]]),
      leftovers: deposit.leftovers,
    });
    return {
      ...base, kind: "zap_in", inputMint: plan.inputMint, amountIn: plan.amountIn, allocations: plan.allocations,
      depositCeilings: deposit.ceilings, depositAmounts: deposit.amounts, estimatedLp: deposit.estimatedLp, minimumLp: deposit.minimumLp,
      wallet: { inputMint: plan.inputMint, inputAmount: plan.amountIn, inputBalance: isSol ? wallet.lamports + spendExistingWsol : inputState.amount, requiredLamports, lamports: wallet.lamports },
    };
  });
}

// ───────── zap out ─────────

export interface ComposeJupiterZapOutParams extends ComposeZapOptions {
  config: CofferConfig;
  /** The snapshot the plan was made on. */
  pool: PoolInfo;
  plan: JupiterZapOutPlan;
  swaps: JupiterZapSwap[];
  wallet: ZapWallet;
  /** Default `"auto"`. */
  unwrapSol?: UnwrapSol;
}

export function composeJupiterZapOut(params: ComposeJupiterZapOutParams): JupiterZapResult<JupiterZapOut> {
  return guarded(() => {
    const { config, pool, plan, swaps, wallet, unwrapSol = "auto" } = params, { user } = wallet;
    const context: Context = { config, pool, plan, swaps, wallet, options: params };
    const unavailable = poolProblem(pool, { swaps: plan.route === "pool" });
    if (unavailable) return stop(unavailable);
    checkInputs(context);

    const { outputMint, outputIndex, poolSwaps, received, withdrawMinimums } = plan, isSol = outputMint.equals(NATIVE_MINT);
    const ownOutput = outputIndex === null ? null : pool.tokens[outputIndex];
    const outputProgram = ownOutput?.tokenProgram ?? swaps[0]?.leg.outputTokenProgram;
    if (!outputProgram) return stop(zapErr("invalid_input", "The plan sells nothing for this output"));
    const output = tokenAccountOf(user, outputMint, outputProgram), outputState = stateOf(wallet, output);
    const outputFee = wallet.mints.get(outputMint.toBase58())?.transferFee;

    // What the wallet gets in the output token: the pool's own slot, swaps inside the pool into it, and Jupiter swaps.
    const fromPool = (amounts: bigint[], swapOut: (swap: (typeof poolSwaps)[number]) => bigint): bigint =>
      (outputIndex === null ? 0n : amounts[outputIndex]) + sumOf(poolSwaps.filter((swap) => swap.tokenOutIndex === outputIndex).map(swapOut));
    const minimumOut = fromPool(withdrawMinimums, (swap) => swap.minOut) + sumOf(swaps.map(({ leg }) => netOfTransferFee(outputFee, leg.minOut)));
    const estimatedOut = fromPool(received, (swap) => swap.quotedOut) + sumOf(swaps.map(({ leg }) => netOfTransferFee(outputFee, leg.quotedOut)));

    const hookedSwap = poolSwaps.length ? hookSlice(context, "swap") : undefined, { extraAccounts } = params;
    const instructions = [
      buildRemoveLiquidityIx(config, pool, { user, lpAmount: toBN(plan.lpAmount), minimumTokenAmounts: withdrawMinimums.map(toBN), hookAccounts: hookSlice(context, "remove"), extraAccounts }),
      ...poolSwaps.map(({ tokenInIndex, tokenOutIndex, amountIn, minOut }) => buildSwapIx(config, pool, { user, tokenInIndex, tokenOutIndex, amountIn: toBN(amountIn), minAmountOut: toBN(minOut), hookAccounts: hookedSwap, extraAccounts })),
      ...swaps.map(({ leg }) => leg.instruction),
    ];

    const leftovers = pool.tokens.flatMap(({ mint }, i) => {
      if (i === outputIndex) return [];
      const sold = sumOf([...poolSwaps.filter((s) => s.tokenInIndex === i).map((s) => s.amountIn), ...swaps.filter((s) => s.tokenIndex === i).map((s) => s.leg.request.amount)]);
      const bought = poolSwaps.filter((s) => s.tokenOutIndex === i);
      return [{ mint, tokenIndex: i, minimum: withdrawMinimums[i] + sumOf(bought.map((s) => s.minOut)) - sold, expected: received[i] + sumOf(bought.map((s) => s.quotedOut)) - sold }];
    });
    const lp = lpAccountOf(pool, user), lpState = stateOf(wallet, lp);
    const { base, requiredLamports, unwraps } = finish(context, {
      needed: [...pool.tokens.filter((_, i) => received[i] > 0n).map((t) => tokenAccountOf(user, t.mint, t.tokenProgram)), output, ...swaps.flatMap(({ leg }) => leg.tokenAccounts)],
      instructions, wrapLamports: 0n,
      closeExistingWsol: isSol && (unwrapSol === "always" || (unwrapSol === "auto" && outputState.amount === 0n)),
      keepNewWsol: isSol && unwrapSol === "never",
      minimums: new Map([[lp.address.toBase58(), lpState.amount - plan.burnedLp], [output.address.toBase58(), outputState.amount + minimumOut]]),
      leftovers,
    });
    return {
      ...base, kind: "zap_out", outputMint, lpAmount: plan.lpAmount, burnedLp: plan.burnedLp, withdrawMinimums, estimatedOut, minimumOut, outputIsNative: isSol && unwraps,
      wallet: { inputMint: pool.lpMint, inputAmount: plan.lpAmount, inputBalance: lpState.amount, requiredLamports, lamports: wallet.lamports },
    };
  });
}

/**
 * Public types of the Jupiter zaps (see `docs/JUPITER_ZAP.md`).
 *
 * Raw token amounts are `bigint` everywhere in this module. A zap is always
 * ONE transaction with ONE signature; every step spends only what the step
 * before it guarantees on chain.
 */
import type { AccountMeta, AddressLookupTableAccount, PublicKey, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import type { TransferFee } from "@solana/spl-token";
import type { SdkError, SdkErrorCode } from "../../types/result";
import type { PoolInfo } from "../../types/pool";
import type { HookExtrasResolver } from "../../types/tx-v61";

// ───────── results ─────────

export type JupiterZapErrorReason =
  /** Bad argument. */
  | "invalid_input"
  /** The caller's `AbortSignal` fired. */
  | "aborted"
  /** Jupiter has no route for a swap. */
  | "no_route"
  /** `fetchBuild` threw: network, rate limit, server error. */
  | "build_failed"
  /** The reply is malformed, differs from the request or holds something that is not allowed. */
  | "build_rejected"
  /** Paused, not seeded, old layout, native hook without accounts, or swaps off (route `"pool"`). */
  | "pool_unavailable"
  /** Paused mint or a Token-2022 extension the pool cannot move. */
  | "token_unsupported"
  /** A token account is frozen or not controlled by the wallet. */
  | "account_ineligible"
  | "amount_too_small"
  /** The guaranteed result is below `minimumAccepted`. */
  | "price_moved"
  /** More than 1232 bytes with the wallet reserve, more than 64 accounts, or more instructions than one transaction runs. */
  | "too_large"
  | "rpc_failed";

export interface JupiterZapError extends SdkError {
  /** Finer than `code`; use it to choose the text and the next step. */
  reason: JupiterZapErrorReason;
}

/** Assignable to `SdkResult<T>`: `error.code` is always one of the codes of 2.1.1. */
export type JupiterZapResult<T> = { ok: true; data: T } | { ok: false; error: JupiterZapError };

const CODE_OF: Record<JupiterZapErrorReason, SdkErrorCode> = {
  invalid_input: "invalid_input",
  aborted: "unknown",
  no_route: "no_liquidity",
  build_failed: "backend_unavailable",
  build_rejected: "backend_invalid_response",
  pool_unavailable: "unsupported_pool_state",
  token_unsupported: "unsupported_token_extension",
  account_ineligible: "invalid_input",
  amount_too_small: "amount_too_small",
  price_moved: "slippage_exceeded",
  too_large: "tx_build_failed",
  rpc_failed: "rpc_unavailable",
};

export const zapOk = <T>(data: T): JupiterZapResult<T> => ({ ok: true, data });
/** `code` overrides the default code of `reason` (an SDK error that already has a better one). */
export const zapErr = (reason: JupiterZapErrorReason, humanMessage: string, cause?: unknown, code: SdkErrorCode = CODE_OF[reason]): { ok: false; error: JupiterZapError } =>
  ({ ok: false, error: { code, reason, humanMessage, cause } });

const REASON_OF_SDK: Partial<Record<SdkErrorCode, JupiterZapErrorReason>> = {
  rpc_unavailable: "rpc_failed", rpc_timeout: "rpc_failed", rpc_rate_limited: "rpc_failed", account_not_found: "rpc_failed", alt_fetch_failed: "rpc_failed",
  amount_too_small: "amount_too_small", deposit_rounding_loss: "amount_too_small", deposit_rounding_search_incomplete: "amount_too_small",
  unsupported_token_extension: "token_unsupported",
  pool_disabled: "pool_unavailable", swaps_disabled: "pool_unavailable", unsupported_pool_state: "pool_unavailable", hook_rejected: "pool_unavailable",
  concentration_factor_invariant: "pool_unavailable", pool_layout_outdated: "pool_unavailable", selloff_window_full: "pool_unavailable",
  token_swaps_disabled: "pool_unavailable", no_liquidity: "pool_unavailable", parse_failure: "pool_unavailable", math_overflow: "pool_unavailable",
};
/** Keep the code and the text of an SDK error, add the zap reason. */
export const fromSdkError = (error: SdkError, fallback: JupiterZapErrorReason = "invalid_input"): { ok: false; error: JupiterZapError } =>
  ({ ok: false, error: { ...error, reason: REASON_OF_SDK[error.code] ?? fallback } });

// ───────── Jupiter build ─────────

/** One exact-input swap to ask Jupiter for. */
export interface JupiterBuildRequest {
  inputMint: PublicKey;
  outputMint: PublicKey;
  /** Exact input, raw units. */
  amount: bigint;
  /** The wallet that signs; input and output use its associated token accounts. */
  taker: PublicKey;
  /** 0..10000. */
  slippageBps: number;
  /** Accounts the route may use, 1..64. A lower limit makes a smaller transaction and maybe a worse price. */
  maxAccounts?: number;
  /** `false`: no step whose venues are chosen on chain. Default: Jupiter may use one. */
  dynamicSwap?: boolean;
  /** Venues the route must not use, by Jupiter's label. */
  excludeDexes?: readonly string[];
}

/**
 * The only network call the SDK does not make itself. Resolve with the JSON
 * of Jupiter `GET /swap/v2/build` (`wrapAndUnwrapSol=false`), without any
 * envelope of a proxy. For "no route" resolve with Jupiter's error body or
 * throw `JupiterNoRouteError`; throw anything else for an outage.
 */
export type FetchJupiterBuild = (request: JupiterBuildRequest, signal?: AbortSignal) => Promise<unknown>;

/** Throw it from `fetchBuild` when the answer means "no route". */
export class JupiterNoRouteError extends Error {
  constructor(message = "Jupiter has no route for this swap") {
    super(message);
    this.name = "JupiterNoRouteError";
  }
}

/** An associated token account. */
export interface ZapTokenAccount {
  address: PublicKey;
  owner: PublicKey;
  mint: PublicKey;
  tokenProgram: PublicKey;
}

/** One step of a route, for display. */
export interface JupiterRouteHop {
  label: string;
  ammKey: string;
  inputMint: string;
  outputMint: string;
  inAmount: bigint;
  outAmount: bigint;
  bps: number;
}

/** A Jupiter reply that passed every check of `validateJupiterBuild`. */
export interface JupiterSwapLeg {
  request: JupiterBuildRequest;
  inputTokenProgram: PublicKey;
  outputTokenProgram: PublicKey;
  /** Associated accounts of the taker. */
  inputAccount: PublicKey;
  outputAccount: PublicKey;
  /** Expected output. With the V2 instructions of `/swap/v2/build` already net of a Token-2022 transfer fee of the output token: do not subtract it again. */
  quotedOut: bigint;
  /** The Jupiter program refuses the swap below this. On the same side of the transfer fee as `quotedOut`. */
  minOut: bigint;
  /** Ratio: 0.001 = 0.1 %. `null` when Jupiter does not say. */
  priceImpactPct: number | null;
  instruction: TransactionInstruction;
  /** Accounts of the taker the route needs; the composer opens the missing ones. */
  tokenAccounts: ZapTokenAccount[];
  /** Addresses only. Their contents are read from the chain, never from the reply. */
  lookupTableAddresses: PublicKey[];
  hops: JupiterRouteHop[];
  /** The split of a step is chosen on chain, so compute units can differ from a simulation. */
  hasDynamicSwap: boolean;
  /** Jupiter's price suggestion, micro-lamports per compute unit. */
  computeUnitPriceMicroLamports: bigint | null;
}

// ───────── wallet ─────────

export interface ZapTokenAccountState extends ZapTokenAccount {
  exists: boolean;
  amount: bigint;
  /** The wallet itself may close it. */
  canClose: boolean;
  /** Rent to open it. */
  rentLamports: bigint;
}

export interface ZapMintInfo {
  mint: PublicKey;
  tokenProgram: PublicKey;
  decimals: number;
  /** Token-2022 transfer fee in force at the epoch of the pool snapshot. */
  transferFee: TransferFee | null;
  accountRentLamports: bigint;
}

/** Everything a composer needs to know about the wallet; see `loadZapWallet`. */
export interface ZapWallet {
  user: PublicKey;
  lamports: bigint;
  /** Key: base58 address of the token account. */
  accounts: ReadonlyMap<string, ZapTokenAccountState>;
  /** Key: base58 mint. Pool tokens, the LP token and the mints of the swaps. */
  mints: ReadonlyMap<string, ZapMintInfo>;
  /** Accounts that demand a memo with every incoming transfer. Key: base58 address. */
  memoAccounts: ReadonlySet<string>;
  /** Active tables with their contents on chain. */
  lookupTables: AddressLookupTableAccount[];
}

// ───────── plan ─────────

/**
 * `"direct"`: Jupiter trades every pool token, the pool only joins or exits.
 * `"pool"`: one token (the anchor) is traded on Jupiter, the others inside the pool.
 */
export type JupiterZapRoute = "direct" | "pool";

export interface JupiterZapRequest {
  /** Pool slot that is bought (zap in) or sold (zap out). */
  tokenIndex: number;
  request: JupiterBuildRequest;
}

export interface JupiterZapSwap {
  tokenIndex: number;
  leg: JupiterSwapLeg;
}

export interface JupiterZapInPlan {
  kind: "zap_in";
  route: JupiterZapRoute;
  pool: PublicKey;
  user: PublicKey;
  slippageBps: number;
  inputMint: PublicKey;
  amountIn: bigint;
  /** Slot of the input token when the pool has it; that part is not swapped. */
  inputIndex: number | null;
  /** Route `"pool"`: the slot Jupiter buys. `null` on `"direct"`. */
  anchorIndex: number | null;
  /** Input units per slot; the sum is `amountIn`. */
  allocations: bigint[];
  requests: JupiterZapRequest[];
}

/** A swap inside the pool after the withdrawal (route `"pool"`). */
export interface ZapPoolSwap {
  tokenInIndex: number;
  tokenOutIndex: number;
  amountIn: bigint;
  quotedOut: bigint;
  minOut: bigint;
}

export interface JupiterZapOutPlan {
  kind: "zap_out";
  route: JupiterZapRoute;
  pool: PublicKey;
  user: PublicKey;
  slippageBps: number;
  outputMint: PublicKey;
  outputIndex: number | null;
  anchorIndex: number | null;
  lpAmount: bigint;
  /** LP the program burns; below `lpAmount` only when it must keep its last 1000 units. */
  burnedLp: bigint;
  /** Expected per slot, after every fee. */
  received: bigint[];
  /** Enforced per slot, and exactly what is sold next. */
  withdrawMinimums: bigint[];
  /** Slots that stay in the wallet unsold. */
  keepTokenIndices: number[];
  poolSwaps: ZapPoolSwap[];
  requests: JupiterZapRequest[];
}

/** `quoteExit`: what burning LP pays, and the pool after it. */
export interface ExitQuote {
  burnedLp: bigint;
  /** Per slot, after the withdraw fee and the token's own transfer fee. */
  received: bigint[];
  withdrawFees: bigint[];
  after: PoolInfo;
}

// ───────── composed zap ─────────

/** Tokens that stay in the wallet on top of its earlier balance. */
export interface ZapLeftover {
  mint: PublicKey;
  tokenIndex: number | null;
  /** At least this much if the pool does not move; on a zap out in any case. */
  minimum: bigint;
  /** If every swap pays its quote. */
  expected: bigint;
  /** Comes back as native SOL because the wSOL account of this zap is closed. */
  asNative: boolean;
}

/** The least a token account of the wallet holds after the transaction. */
export interface ZapBalanceFloor {
  account: PublicKey;
  mint: PublicKey;
  before: bigint;
  minimum: bigint;
  /** A Lighthouse check in the transaction enforces it. */
  guarded: boolean;
}

/** What the zap takes and what the wallet has. Not checked by the composer, so that a preview works. */
export interface ZapWalletNeeds {
  /** The input token, or the LP mint for a zap out. */
  inputMint: PublicKey;
  inputAmount: bigint;
  /** For a SOL input: native SOL plus the wSOL the caller allowed to spend. */
  inputBalance: bigint;
  /** Wrapped SOL plus the rent of every account this transaction opens. Add the network fee. */
  requiredLamports: bigint;
  lamports: bigint;
}

export interface JupiterZapBase {
  route: JupiterZapRoute;
  pool: PublicKey;
  user: PublicKey;
  /** All three belong to ONE transaction, in this order. They hold no compute budget instruction. */
  setup: TransactionInstruction[];
  instructions: TransactionInstruction[];
  cleanup: TransactionInstruction[];
  lookupTables: AddressLookupTableAccount[];
  /** Heap the transaction must request; `null` = the default 32 KiB. */
  heapFrameBytes: number | null;
  swaps: JupiterZapSwap[];
  leftovers: ZapLeftover[];
  balanceFloors: ZapBalanceFloor[];
  wallet: ZapWalletNeeds;
  /** Native SOL this zap turns into wSOL. */
  wrapLamports: bigint;
  /** Rent of the accounts that stay open. A temporary wSOL account gives its rent back. */
  rentLamports: bigint;
  createdAccounts: ZapTokenAccount[];
  hasDynamicSwap: boolean;
  /** Highest suggestion of the swaps, micro-lamports. Cap it before use. */
  suggestedComputeUnitPrice: bigint | null;
  /** Chain clock of the pool snapshot, unix seconds. */
  quotedAt: number;
}

export interface JupiterZapIn extends JupiterZapBase {
  kind: "zap_in";
  inputMint: PublicKey;
  /** The zap takes at most this much of the input token. */
  amountIn: bigint;
  allocations: bigint[];
  /** The pool takes at most this per slot from the wallet: only what this transaction brought in. */
  depositCeilings: bigint[];
  /** What the deposit takes per slot if the pool does not move. */
  depositAmounts: bigint[];
  /** LP minted if the pool does not move before the transaction lands. */
  estimatedLp: bigint;
  /** The program refuses the deposit below this. */
  minimumLp: bigint;
}

export interface JupiterZapOut extends JupiterZapBase {
  kind: "zap_out";
  outputMint: PublicKey;
  lpAmount: bigint;
  burnedLp: bigint;
  withdrawMinimums: bigint[];
  estimatedOut: bigint;
  /** Sum of the minimums the programs enforce. */
  minimumOut: bigint;
  /** `false` for a SOL output that stays as wSOL in an account the wallet already had. */
  outputIsNative: boolean;
}

export interface ComposeZapOptions {
  /** Clock seconds to price at; default: the clock of the pool snapshot. */
  nowSeconds?: number;
  /** Lighthouse checks for accounts with an earlier balance that a Jupiter swap can write. Default `true`. */
  balanceGuards?: boolean;
  /** Only for pools with a native hook: its extra accounts. Without it such a pool is `pool_unavailable`. */
  resolveHookExtras?: HookExtrasResolver;
  /** Token-2022 transfer-hook / memo tail of the pool instructions. */
  extraAccounts?: AccountMeta[];
}

/**
 * SOL output when the wallet already has a wSOL account. `"auto"`: close it
 * only when it is empty. `"always"`: close it, which also unwraps what was
 * in it. `"never"`: the output stays as wSOL.
 */
export type UnwrapSol = "auto" | "always" | "never";

// ───────── transaction ─────────

export interface CompiledJupiterZap {
  /** Unsigned v0 transaction; the only required signature is `zap.user`. */
  transaction: VersionedTransaction;
  wireBytes: number;
  /** Bytes left below 1232. */
  remainingBytes: number;
  accountLocks: number;
  /** Instructions it runs at least, inner ones and the compute budget included; the runtime stops after 64. */
  steps: number;
  computeUnitLimit: number;
  /** The tables the message uses. */
  lookupTables: AddressLookupTableAccount[];
}

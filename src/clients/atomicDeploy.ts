/**
 * atomicDeploy — `buildAtomicDeploy`: a pool deployment that costs the
 * creator exactly ONE wallet approval and is never tradable before the
 * creator's last transaction lands (v6.1, T8 launch protection). Faithful
 * port of `contracts/tests/utils/one-tx-deploy.ts`.
 *
 * ## What one deploy is
 *
 * ```text
 *   initialize_pool(weights, virtual balances, fee, pool_id, lp_metadata, fees, hook)
 *   + idempotent ATA creation (n vaults + creator LP account)
 *   + seed_liquidity(token_amounts, lp_amount)
 *   [+ set_swaps_enabled(false)]            ← "paused launch"
 * ```
 *
 * The pool program never has an "open but unseeded" state a third party
 * can act on (§Launch invariants), so the builder only has to keep the SEED
 * inside the creator's own transactions and, for a paused launch, keep
 * `set_swaps_enabled(false)` in the SAME transaction as the seed.
 *
 * ## Layouts (chosen automatically, smallest first)
 *
 * ```text
 *   single   [tx1 = init + vault ATAs + LP ATA + seed (+pause)]        n = 2
 *   split    [tx1 = vault ATAs]
 *            [tx2 = init + LP ATA + seed (+pause)]                     n = 3 … 5
 *   alt-1    [tx1 = ALT create+extend (+ spilled vault ATAs)]
 *            [tx2 = init + other ATAs + seed (+pause)]                 n = 5 … 7
 *   alt-2    [tx1 = ALT] [tx2 = init + spilled vault ATAs]
 *            [tx3 = other ATAs + seed (+pause)]                        n = 7 … 10
 * ```
 *
 * (Typical ranges under the seed log budget; LP metadata length, a priority
 * fee, the Jito marker, a paused launch and the token programs move them.)
 * `single` and `split` are plain transactions with no Address Lookup Table:
 * a vault ATA depends on neither the pool account nor a table, so `split`
 * creates them first and keeps `initialize_pool` + seed atomic. Above that
 * the static key array alone exceeds the 1232-byte packet, so an ALT is
 * created in tx1 with the DETERMINISTIC addresses of the pool, LP mint,
 * vaults and user accounts (none has to exist yet). An ALT cannot be
 * referenced in the slot it was extended, so tx1 must land one slot before
 * the rest — `sendAtomicDeploy` waits. All transactions share one
 * blockhash (valid 150 slots) and `wallet.signAllTransactions(txs)` is one
 * popup. Every multi-transaction layout puts `initialize_pool` in the SECOND
 * transaction and the seed (+ pause) in the LAST one: a sender lands tx1,
 * then the rest in order, and verifies the pool right after tx2.
 *
 * ## Seed log budget
 *
 * The runtime keeps 10,000 bytes of a transaction's log
 * (`SOLANA_LOG_LIMIT`); the line that would cross the cap becomes
 * `Log truncated` and every later line is lost. Coffer events exist only as
 * `Program data:` lines and the seed's `LiquidityAddedV2` is the deploy's
 * last one, so a seed transaction that also creates every ATA loses it
 * first: a new ATA logs 1.1–1.35 KB (Token-2022 with a permanent delegate,
 * e.g. xStocks, the most), `initialize_pool` 2.9–4.1 KB, the seed 1.3–4.2 KB.
 * Mainnet, 2026-11: n = 3 deploys reached the cap inside the seed, n = 6
 * xStocks deploys before it started, and the indexer missed the seeds.
 * `layout: "auto"` therefore keeps the seed transaction's estimated log
 * (`estimateDeployLogBytes`: event lines exact from the IDL, every other
 * line measured on mainnet and rounded up) within `SEED_LOG_BUDGET` = 9,000
 * B by moving vault ATA creations into an earlier transaction — tx1 in
 * `split` / alt-1, next to `initialize_pool` in alt-2 (init first, so its
 * own events lead that log) — and takes the first of single → split →
 * alt-1 → alt-2 that fits, the fewest moved ATAs first. When hook code runs
 * in the seed (native add-liquidity callbacks, an armed transfer hook) no
 * layout has a bounded seed log: the search falls back to the budget-free
 * single → alt-1 → alt-2 of before and the result reports
 * `seedLogBudgetExceeded`. A native hook without seed callbacks still runs
 * `OnRegister` inside `initialize_pool`, so the budget puts init in its own
 * transaction (alt-2). Explicit `layout: "single" | "alt"` ignore the
 * budget; every result reports `estimatedSeedTxLogBytes`.
 *
 * ## Launch invariants (why the split layouts are safe)
 *
 * Between `initialize_pool` and `seed_liquidity` the pool exists with
 * `swaps_enabled = true` but zero reserves and `lp_supply = 0`. In that
 * state every third-party instruction reverts (`swap` →
 * `InsufficientLiquidity`, `add_liquidity` → `PoolNotSeeded`,
 * `remove_liquidity` → `InvalidLpAmount`, `seed_liquidity` →
 * `SeedDepositNotPoolAdmin`, `fund_sidelined_token` → `Unauthorized`, zap →
 * `PoolNotSeeded`, every setter → `Unauthorized`). Only the pool admin (=
 * the creator / fee payer) can seed, so the pool becomes tradable exactly
 * when the creator's seed transaction lands — and not at all when that
 * transaction also carries `set_swaps_enabled(false)`.
 *
 * What atomicity does NOT do: stop a back-run of the seed (or of the later
 * "open trading" transaction) at the creator's chosen virtual price. That
 * is economics, not a window in the program.
 *
 * ## Facts baked into the design
 *
 * - Top-level invoked program IDs and the fee payer are always static keys.
 * - tx1 (ALT) has its own size ceiling: one `ExtendLookupTable` carries
 *   ~30 addresses before tx1 passes 1232 B; the builder packs the largest
 *   prefix that fits and lets the rest stay static.
 * - `MAX_INSTRUCTION_TRACE_LENGTH = 64` counts CPIs: an idempotent ATA
 *   creation is 5, `initialize_pool` is 10 (T1 metadata CPIs + the LP
 *   transfer-fee config), the seed is `2 + n`. The builder spills the
 *   MINIMUM number of vault ATA creations the trace and log budgets allow
 *   into an earlier transaction.
 * - The ALT is deliberately NOT frozen: a deploy that fails after tx1 can
 *   deactivate + close it and recover the rent.
 * - `poolId` is random (`randomBytes(8)`), never `Date.now()`: a guessable
 *   id lets a squatter create the PDA first. The builder rejects an
 *   existing PDA up front, and `sendAtomicDeploy` verifies the created pool
 *   against the EXACT signed intent (`verifyCreatedPool`) before seeding
 *   (alt-2) / before reporting success. Pending-deploy recovery = rebuild
 *   with the same `poolId`.
 * - `jitoDontFront`: adds the `jitodontfront…` read-only account to the
 *   ComputeBudget instruction of the seed transaction (the ComputeBudget
 *   program ignores accounts), so a Jito bundle cannot place another
 *   transaction in front of it. Harmless on a plain RPC.
 *
 * ## Jito bundles
 *
 * When submitting through a block engine, bundle ONLY the pool
 * transactions (`bundleTransactions` = `transactions.slice(layout ===
 * "single" ? 0 : 1)`): the ALT creation transaction cannot share a bundle
 * with them (the table must be extended one slot earlier), so land tx1 over
 * RPC first, wait a slot, then bundle the rest with `jitoDontFront: true`.
 * `split` follows the same rule: land its vault-ATA transaction over RPC,
 * then bundle the init + seed transaction alone (the marker requires the
 * seed transaction to lead its bundle). Fall back to `sendAtomicDeploy`
 * over plain RPC when the block engine is unavailable.
 */

// @noble/hashes instead of Node "crypto": the package root must bundle for
// the browser (SDK-MAIN-003).
import { randomBytes } from "@noble/hashes/utils";
import {
  type AccountInfo,
  type AccountMeta,
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  type Commitment,
  ComputeBudgetProgram,
  Connection,
  MessageV0,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
} from "@solana/spl-token";
import BN from "bn.js";
import { CofferConfig, DEFAULT_INITIAL_LP_SUPPLY, HOOK_FLAGS } from "../config";
import type {
  AtomicDeployParams,
  AtomicDeployResult,
  DeployLayout,
  ExpectedPoolIdentity,
  LpMetadataArgs,
  SendDeployResult,
} from "../types/tx-v61";
import { COFFER_POOL_IDL } from "../idl";
import { byteLength, validateLpMetadata } from "../utils/lpMetadata";
import { requireHookSlice, validateHookConfig } from "../utils/hooks";
import { validateTransferMintSnapshot } from "../parsers/mintAccount";
import { tokenTransferBlockers, unsupportedMintExtensions } from "../utils/extensions";
import { netOfTransferFee, selectEpochFee } from "../math/transferFee";
import { resolveTransferExtraAccounts, MintSnapshot, AccountReader, MEMO_PROGRAM_ID } from "../utils/transferProfile";
import { deriveAta, deriveLpMint, derivePoolPda } from "../utils/pda";
import { verifyCreatedPool, type PoolAccountReader } from "./poolIdentity";
import { buildInitializePoolIx, buildSeedLiquidityRawIx, buildSetSwapsEnabledIx } from "./tx-builders";

/** Legacy packet limit — a serialized transaction must not exceed this. */
export const SOLANA_TX_LIMIT = 1232;

/**
 * `MAX_INSTRUCTION_TRACE_LENGTH` from the Solana runtime: the total number of
 * instructions a single transaction may process, top-level AND CPI. Budget a
 * couple of slots below it.
 */
export const TRACE_BUDGET = 62;

/**
 * Trace slots one `AssociatedTokenAccount::CreateIdempotent` costs when the
 * account does not exist yet: the ATA program itself, plus its CPIs to
 * `GetAccountDataSize`, `SystemProgram::CreateAccount`,
 * `InitializeImmutableOwner` and `InitializeAccount3`.
 */
export const ATA_CREATE_TRACE = 5;

/**
 * Trace slots `initialize_pool` costs (v6.1, T1 + LP transfer fee): itself,
 * the pool account's `CreateAccount`, the LP mint's `CreateAccount` +
 * `TransferFeeConfig::Initialize` + `MetadataPointer::Initialize` +
 * `InitializeMint2`, the rent top-up `Transfer`, then
 * `TokenMetadata::Initialize`, `UpdateField("pool")` and
 * `UpdateAuthority(None)`. A pool or LP-mint address that already holds
 * lamports costs 2 more each (`Transfer` + `Allocate` + `Assign` instead of
 * `CreateAccount`); the builder adds them when it sees one.
 */
export const INIT_POOL_TRACE = 10;

/** Trace slots `seed_liquidity` costs: itself, n `transfer_checked`, one `mint_to`. */
export const seedTrace = (n: number): number => 2 + n;

/** Bytes of slack the seed transaction must retain before the builder spends them on an optional instruction. */
const SIZE_HEADROOM = 32;

/**
 * Jito "don't front" marker account: any transaction referencing it is
 * rejected by the block engine unless it is the first transaction of its
 * bundle. It does not exist on chain and must be read-only.
 */
export const JITO_DONT_FRONT = new PublicKey("jitodontfront111111111111111111111111111111");

/** `CofferPoolConfig` account: size and discriminator the builder checks before spending anything. */
export const POOL_CONFIG_LEN = 202;
export const POOL_CONFIG_DISCRIMINATOR = Buffer.from("041df30a8e40e876", "hex");

// ─── Connection subset (stub-able in tests) ─────────────────────────────────

export interface DeployBuildConnection {
  getMultipleAccountsInfo(keys: PublicKey[], commitment?: Commitment): Promise<(AccountInfo<Buffer> | null)[]>;
  getLatestBlockhash(commitment?: Commitment): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  getBlockHeight(commitment?: Commitment): Promise<number>;
  getSlot(commitment?: Commitment): Promise<number>;
}

export interface DeploySendConnection extends PoolAccountReader {
  sendRawTransaction(raw: Buffer | Uint8Array | number[], options?: { skipPreflight?: boolean }): Promise<string>;
  confirmTransaction(strategy: { signature: string; blockhash: string; lastValidBlockHeight: number }, commitment?: Commitment): Promise<{ value: { err: unknown } }>;
  getSlot(commitment?: Commitment): Promise<number>;
  getTransaction(signature: string, options: { commitment?: "confirmed" | "finalized"; maxSupportedTransactionVersion?: number }): Promise<{ meta?: { computeUnitsConsumed?: number } | null } | null>;
}

// ─── Size accounting ─────────────────────────────────────────────────────────

/** compact-u16 (shortvec) encoded length of `n`. */
function shortVecLen(n: number): number {
  if (n < 0x80) return 1;
  if (n < 0x4000) return 2;
  return 3;
}

/**
 * Exact wire size of a v0 transaction, computed analytically.
 * `VersionedTransaction.serialize()` encodes into a fixed 1232-byte buffer
 * and throws `RangeError` past it — useless for deciding whether something
 * fits. This reproduces the wire format byte-for-byte instead.
 */
export function v0WireSize(msg: MessageV0): number {
  let size = 1; // version prefix (0x80)
  size += 3; // header
  size += shortVecLen(msg.staticAccountKeys.length) + 32 * msg.staticAccountKeys.length;
  size += 32; // blockhash
  size += shortVecLen(msg.compiledInstructions.length);
  for (const ci of msg.compiledInstructions) {
    size += 1; // program id index
    size += shortVecLen(ci.accountKeyIndexes.length) + ci.accountKeyIndexes.length;
    size += shortVecLen(ci.data.length) + ci.data.length;
  }
  size += shortVecLen(msg.addressTableLookups.length);
  for (const l of msg.addressTableLookups) {
    size += 32;
    size += shortVecLen(l.writableIndexes.length) + l.writableIndexes.length;
    size += shortVecLen(l.readonlyIndexes.length) + l.readonlyIndexes.length;
  }
  const numSigs = msg.header.numRequiredSignatures;
  return shortVecLen(numSigs) + 64 * numSigs + size;
}

/** Total distinct accounts a v0 message touches, table lookups included. */
export function v0AccountCount(msg: MessageV0): number {
  let n = msg.staticAccountKeys.length;
  for (const l of msg.addressTableLookups) {
    n += l.writableIndexes.length + l.readonlyIndexes.length;
  }
  return n;
}

/**
 * 8 cryptographically random bytes as an unsigned 64-bit `pool_id`.
 * `Date.now()` is ~41 bits of fully predictable entropy: an observer can
 * pre-compute the pool PDA for every plausible timestamp and squat it.
 */
export function randomPoolId(): BN {
  return new BN(Buffer.from(randomBytes(8)), "le");
}

// ─── Log budget ──────────────────────────────────────────────────────────────
//
// Upper bounds of what the deploy's instructions log. Event lines are exact
// (Borsh size from the shipped IDL → base64); every other line comes from
// mainnet logs, sized for the widest program id (44 chars) and compute-unit
// counters, so the estimate never falls below the real log of the same
// instructions.

/**
 * Per-transaction log cap of mainnet validators and RPC nodes
 * (`--log-messages-bytes-limit` default): the line that would reach it
 * becomes `Log truncated` and every later line is dropped.
 */
export const SOLANA_LOG_LIMIT = 10_000;

/**
 * Bytes the estimated log of the transaction carrying `seed_liquidity` may
 * take (`layout: "auto"`). The 1,000 B below `SOLANA_LOG_LIMIT` absorb what
 * the build cannot see: lamports an observer sends to a not-yet-created
 * account between the deploy's transactions turn its `CreateAccount` into
 * `Transfer` + `Allocate` + `Assign` (+200 B per account).
 */
export const SEED_LOG_BUDGET = 9_000;

/** One ComputeBudget instruction: `invoke [1]` + `success` (a builtin logs nothing else). */
export const COMPUTE_BUDGET_LOG_BYTES = 121;

/**
 * One `CreateIdempotent` that creates its account (every ATA of a deploy is
 * new: the pool PDA and the LP mint are). Mainnet: Token-2022 1,233 B,
 * Token-2022 with a permanent delegate (xStocks, PYUSD) 1,337 B (+104 B
 * "Warning: Mint has a permanent delegate…"), SPL Token (p-token) 1,092 B
 * (the pre-p-token program logs every `Instruction:` and "Please upgrade
 * to SPL Token 2022 for immutable owner support", ≈ 1,310 B); +4 B under a
 * 7-digit compute-unit limit.
 */
export const ATA_CREATE_LOG_BYTES = 1_350;

/**
 * `initialize_pool` lines other than its two events: invoke,
 * `Instruction: InitializePool`, consumed, success and the ten CPIs of
 * `INIT_POOL_TRACE`. 2,057 B on mainnet for n = 3 and n = 6 alike (the
 * handler's CPIs do not depend on n); rounded up for wider counters.
 */
export const INIT_POOL_RUNTIME_LOG_BYTES = 2_100;

/** Two more System Program frames (`Transfer` / `Allocate` / `Assign` instead of `CreateAccount`, 99 B each) for an address that already holds lamports. */
export const PREFUNDED_ACCOUNT_LOG_BYTES = 200;

/** `Program <id> invoke [d]` + `Program <id> consumed <x> of <y> compute units` + `Program <id> success`, `y` ≤ 1,400,000. */
const frameLogBytes = (programIdLen: number, consumedDigits: number): number =>
  (8 + programIdLen + 11) + (8 + programIdLen + 10 + consumedDigits + 4 + 7 + 14) + (8 + programIdLen + 8);
/** A top-level coffer-pool frame: the program id may take 44 chars, its counters 7 digits. */
const POOL_FRAME_LOG_BYTES = frameLogBytes(44, 7);
/** A token / memo program CPI frame (43-char ids, ≤ 99,999 CU). */
const TOKEN_CPI_FRAME_LOG_BYTES = frameLogBytes(43, 5);
const logLine = (message: string): number => "Program log: ".length + message.length;
/** `invoke_memo_if_required` logs `Memo (len 20): "coffer-pool-transfer"`. */
const MEMO_CPI_LOG_BYTES = TOKEN_CPI_FRAME_LOG_BYTES + logLine('Memo (len 20): "coffer-pool-transfer"');

/** `Program data: <base64>` carrying a `payloadBytes`-byte event (discriminator included). */
export function programDataLogBytes(payloadBytes: number): number {
  return "Program data: ".length + 4 * Math.ceil(payloadBytes / 3);
}

type IdlFieldType = string | { vec?: IdlFieldType; option?: IdlFieldType; array?: [IdlFieldType, number]; defined?: string | { name: string } };
interface IdlStructLike { name: string; type: { kind: string; fields?: Array<{ name: string; type: IdlFieldType }> } }

const BORSH_PRIMITIVE_BYTES: Record<string, number> = {
  bool: 1, u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, f32: 4, u64: 8, i64: 8, f64: 8, u128: 16, i128: 16, pubkey: 32,
};

/**
 * Borsh size of a coffer-pool event as `emit!` writes it: the 8-byte
 * discriminator plus the fields, walked from the shipped IDL. Every `vec` /
 * `bytes` holds `vecLen` items (event vectors are `token_count` long), every
 * `string` takes the UTF-8 length of `strings[field]`, an `option` counts
 * as `Some`. Throws for an unknown event or a missing string.
 */
export function cofferEventBytes(event: string, vecLen: number, strings: Record<string, string> = {}): number {
  const idl = COFFER_POOL_IDL as unknown as { events: { name: string }[]; types: IdlStructLike[] };
  if (!idl.events.some((e) => e.name === event)) throw new Error(`coffer_pool IDL has no event ${event}`);
  const struct = (name: string): number => {
    const def = idl.types.find((t) => t.name === name);
    if (!def || def.type.kind !== "struct" || !def.type.fields) throw new Error(`coffer_pool IDL has no struct ${name}`);
    return def.type.fields.reduce((sum, f) => sum + size(f.type, f.name), 0);
  };
  const size = (type: IdlFieldType, field: string): number => {
    if (typeof type === "string") {
      if (type in BORSH_PRIMITIVE_BYTES) return BORSH_PRIMITIVE_BYTES[type];
      if (type === "bytes") return 4 + vecLen;
      if (type === "string") {
        const value = strings[field];
        if (value === undefined) throw new Error(`event field ${field} is a string: pass its value`);
        return 4 + byteLength(value);
      }
    } else if (type.vec !== undefined) return 4 + vecLen * size(type.vec, field);
    else if (type.option !== undefined) return 1 + size(type.option, field);
    else if (type.array !== undefined) return type.array[1] * size(type.array[0], field);
    else if (type.defined !== undefined) return struct(typeof type.defined === "string" ? type.defined : type.defined.name);
    throw new Error(`unsupported IDL type ${JSON.stringify(type)} in event ${event}`);
  };
  return 8 + struct(event);
}

/**
 * Upper bound of the `initialize_pool` log: `INIT_POOL_RUNTIME_LOG_BYTES`
 * (+ `PREFUNDED_ACCOUNT_LOG_BYTES` per pool / LP-mint address that already
 * holds lamports) + the `PoolInitializedV2` and `LpTransferFeeUpdated`
 * lines, exact. `Infinity` with a native hook: `OnRegister` runs the hook
 * program, whose logs are unknown.
 */
export function initializePoolLogBytes(p: { tokenCount: number; lpMetadata: LpMetadataArgs; hooked?: boolean; prefundedAccounts?: number }): number {
  if (p.hooked) return Infinity;
  const strings = { lp_name: p.lpMetadata.name, lp_symbol: p.lpMetadata.symbol, lp_uri: p.lpMetadata.uri };
  return INIT_POOL_RUNTIME_LOG_BYTES + PREFUNDED_ACCOUNT_LOG_BYTES * (p.prefundedAccounts ?? 0) +
    programDataLogBytes(cofferEventBytes("PoolInitializedV2", p.tokenCount, strings)) +
    programDataLogBytes(cofferEventBytes("LpTransferFeeUpdated", p.tokenCount));
}

/**
 * Upper bound of the `seed_liquidity` log: invoke, `Instruction:
 * SeedLiquidity`, consumed, success; one `TransferChecked` CPI per funded
 * leg (default: every slot) and a memo CPI ahead of each of `memoLegs`; the
 * LP `MintTo`; the `LiquidityAddedV2` line (exact, always the last line
 * before consumed / success). `Infinity` when hook code runs in the seed
 * (native add-liquidity callbacks or an armed Token-2022 transfer hook on a
 * funded leg).
 */
export function seedLiquidityLogBytes(p: { tokenCount: number; fundedLegs?: number; memoLegs?: number; hooked?: boolean }): number {
  if (p.hooked) return Infinity;
  const funded = p.fundedLegs ?? p.tokenCount;
  return POOL_FRAME_LOG_BYTES + logLine("Instruction: SeedLiquidity") +
    funded * (TOKEN_CPI_FRAME_LOG_BYTES + logLine("Instruction: TransferChecked")) +
    (p.memoLegs ?? 0) * MEMO_CPI_LOG_BYTES +
    TOKEN_CPI_FRAME_LOG_BYTES + logLine("Instruction: MintTo") +
    programDataLogBytes(cofferEventBytes("LiquidityAddedV2", p.tokenCount));
}

/** Upper bound of the `set_swaps_enabled` log, its `SwapsEnabledUpdatedV2` line included. */
export function setSwapsEnabledLogBytes(): number {
  return POOL_FRAME_LOG_BYTES + logLine("Instruction: SetSwapsEnabled") + programDataLogBytes(cofferEventBytes("SwapsEnabledUpdatedV2", 0));
}

/** Deploy-wide inputs of `estimateDeployLogBytes`. */
export interface DeployLogParams {
  tokenCount: number;
  lpMetadata: LpMetadataArgs;
  /** Non-zero seed amounts (default: every slot). */
  fundedLegs?: number;
  /** Seed legs that invoke the memo program first (memo-required destinations). */
  memoLegs?: number;
  /** A native hook is configured: `initialize_pool` runs `OnRegister`. */
  registrationHook?: boolean;
  /** Hook code runs in the seed (native add-liquidity callbacks, armed transfer hooks). */
  seedHooks?: boolean;
  /** Pool / LP-mint addresses that already hold lamports (0..2). */
  prefundedAccounts?: number;
}

/** The deploy instructions one transaction carries. */
export interface DeployTxLogShape {
  computeBudgetIxs?: number;
  initializePool?: boolean;
  /** Creating `CreateIdempotent` instructions (vault ATAs and the creator's LP ATA). */
  ataCreates?: number;
  seedLiquidity?: boolean;
  setSwapsEnabled?: boolean;
}

/**
 * Upper bound of the log bytes of one deploy transaction — compare it with
 * `SOLANA_LOG_LIMIT` / `SEED_LOG_BUDGET`. Pure. `Infinity` when the
 * transaction runs hook code (unknown logs).
 */
export function estimateDeployLogBytes(deploy: DeployLogParams, tx: DeployTxLogShape): number {
  return (tx.computeBudgetIxs ?? 0) * COMPUTE_BUDGET_LOG_BYTES +
    (tx.initializePool
      ? initializePoolLogBytes({ tokenCount: deploy.tokenCount, lpMetadata: deploy.lpMetadata, hooked: deploy.registrationHook, prefundedAccounts: deploy.prefundedAccounts })
      : 0) +
    (tx.ataCreates ?? 0) * ATA_CREATE_LOG_BYTES +
    (tx.seedLiquidity
      ? seedLiquidityLogBytes({ tokenCount: deploy.tokenCount, fundedLegs: deploy.fundedLegs, memoLegs: deploy.memoLegs, hooked: deploy.seedHooks })
      : 0) +
    (tx.setSwapsEnabled ? setSwapsEnabledLogBytes() : 0);
}

function dedupe(keys: PublicKey[]): PublicKey[] {
  const seen = new Set<string>();
  const out: PublicKey[] = [];
  for (const k of keys) {
    const s = k.toBase58();
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(k);
  }
  return out;
}

// ─── Builder ─────────────────────────────────────────────────────────────────

/** Byte offset of `decimals` in an SPL / Token-2022 `Mint` account. */
const MINT_DECIMALS_OFFSET = 44;

/**
 * Build the one-approval pool deploy: `initialize_pool (+ LP metadata)` +
 * ATAs + `seed_liquidity` [+ `set_swaps_enabled(false)`], as ONE
 * transaction when it fits and the minimal number otherwise — in
 * `layout: "auto"` the smallest layout whose seed transaction keeps its
 * estimated log within `SEED_LOG_BUDGET` (see "Seed log budget" above).
 * Transactions are returned unsigned and share one blockhash, so the caller
 * signs them together in a single `signAllTransactions` prompt and lands
 * them with `sendAtomicDeploy`.
 *
 * @throws on inconsistent arrays, an existing pool PDA, an invalid config,
 *   invalid LP metadata, a non-Token-2022 LP program, an invalid hook
 *   config, or when no layout fits the packet / trace limits.
 */
export async function buildAtomicDeploy(
  cfg: CofferConfig,
  connection: DeployBuildConnection | Connection,
  params: AtomicDeployParams,
): Promise<AtomicDeployResult> {
  const { payer, config, mints, weights, virtualBalances, swapFeeRate, seedAmounts } = params;
  const programId = cfg.programs.cofferPool;

  const n = mints.length;
  if (n < 2 || n > 10) throw new Error(`token count ${n} outside [2, 10]`);
  if (weights.length !== n || virtualBalances.length !== n || seedAmounts.length !== n) {
    throw new Error("weights / virtualBalances / seedAmounts must match mints length");
  }
  if (!seedAmounts.some((a) => !a.isZero())) {
    throw new Error("seed deposit needs at least one non-zero amount");
  }
  const weightSum = weights.reduce((acc, w) => acc.add(w), new BN(0));
  if (!weightSum.eqn(10_000)) throw new Error(`weights must sum to 10000 (got ${weightSum})`);
  if (virtualBalances.some((vb) => vb.isZero() || vb.isNeg())) throw new Error("virtualBalances must all be > 0");
  // v6.1 (T22): the seed books `actual_i = net_i` against `virtual_i`, so the
  // NET seed amount must stay below the virtual balance.
  seedAmounts.forEach((a, i) => {
    if (a.isNeg() || a.bitLength() > 64) throw new Error(`seedAmounts[${i}] must be an unsigned 64-bit BN`);
  });

  const initialLpSupply = params.initialLpSupply ?? new BN(DEFAULT_INITIAL_LP_SUPPLY.toString());
  const lpTokenProgram = params.lpTokenProgram ?? TOKEN_2022_PROGRAM_ID;
  if (!lpTokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
    throw new Error("lpTokenProgram must be Token-2022: v6.1 LP mints carry in-mint metadata");
  }
  const lpMetadata = validateLpMetadata(params.lpMetadata);
  const creatorFeeBps = params.creatorFeeBps ?? 0;
  const depositFeeBps = params.depositFeeBps ?? 0;
  const withdrawFeeBps = params.withdrawFeeBps ?? 0;
  const hookConfig = params.hookConfig ?? null;
  if (hookConfig) validateHookConfig(hookConfig, programId);
  const hookAccounts = hookConfig ? (params.hookAccounts ?? []) : [];
  if (hookConfig && hookAccounts.length !== hookConfig.accountsLen) {
    throw new Error(`hookAccounts length ${hookAccounts.length} != hookConfig.accountsLen ${hookConfig.accountsLen}`);
  }
  const poolId = params.poolId ?? randomPoolId();
  const swapsEnabledAtLaunch = params.swapsEnabledAtLaunch ?? true;
  const layoutMode = params.layout ?? "auto";
  const allowSplit = params.allowSplit ?? true;
  const jitoDontFront = params.jitoDontFront ?? false;
  // The seed runs no `pow` per token (v6.1, T2): keep a linear margin per
  // token and cap at the per-transaction ceiling.
  const computeUnitLimit = params.computeUnitLimit ?? Math.min(1_400_000, 200_000 + n * 60_000);

  // Mint ownership, decimals and epoch are read even when caller supplies program hints.
  let snapshots: MintSnapshot[];
  let epoch: bigint;
  if (params.seedMintSnapshots !== undefined || params.seedEpoch !== undefined) {
    if (!params.seedMintSnapshots || params.seedEpoch === undefined) throw new Error("seedMintSnapshots and seedEpoch must be supplied together");
    snapshots = params.seedMintSnapshots.map(m => ({ ...m, data: Buffer.from(m.data) }));
    epoch = params.seedEpoch;
  } else {
    const infos = await connection.getMultipleAccountsInfo([...mints, SYSVAR_CLOCK_PUBKEY], "confirmed");
    snapshots = mints.map((address, i) => {
      const info = infos[i];
      if (!info) throw new Error(`mint ${address.toBase58()} does not exist`);
      return { address, owner: info.owner, data: Buffer.from(info.data) };
    });
    const clock = infos[n];
    if (!clock || !clock.owner.equals(new PublicKey("Sysvar1111111111111111111111111111111111111")) || clock.data.length !== 40) throw new Error("Invalid Clock snapshot for seed epoch");
    epoch = clock.data.readBigUInt64LE(16);
  }
  if (epoch < 0n || epoch > (1n << 64n) - 1n) throw new Error("seedEpoch must be u64");
  if (snapshots.length !== n || new Set(mints.map(m => m.toBase58())).size !== n) throw new Error("mint snapshot length or duplicate mint");
  if (params.tokenPrograms && params.tokenPrograms.length !== n) throw new Error("tokenPrograms length mismatch");
  if (params.tokenDecimals && params.tokenDecimals.length !== n) throw new Error("tokenDecimals length mismatch");
  const decoded = snapshots.map((m, i) => {
    if (!m.address.equals(mints[i])) throw new Error(`mint snapshot order mismatch at ${i}`);
    if (!m.owner.equals(TOKEN_PROGRAM_ID) && !m.owner.equals(TOKEN_2022_PROGRAM_ID)) throw new Error(`Invalid mint owner at ${i}`);
    if (params.tokenPrograms && !m.owner.equals(params.tokenPrograms[i])) throw new Error(`tokenPrograms owner mismatch at ${i}`);
    if (m.owner.equals(TOKEN_PROGRAM_ID) && m.data.length !== 82) throw new Error(`Invalid SPL mint layout at ${i}`);
    const mint = validateTransferMintSnapshot(m.address, m.owner, Buffer.from(m.data));
    if (params.tokenDecimals && mint.decimals !== params.tokenDecimals[i]) throw new Error(`tokenDecimals mismatch at ${i}`);
    const blockers = tokenTransferBlockers({ index: i, mint: m.address, tokenProgram: m.owner, unsupportedExtensions: unsupportedMintExtensions(mint.extensions), paused: mint.pausableConfig?.paused ?? false });
    if (!seedAmounts[i].isZero() && blockers.length) throw new Error(`Unsupported seed mint ${i}: ${blockers.join("; ")}`);
    return mint;
  });
  const tokenPrograms = snapshots.map(m => m.owner);
  const tokenDecimals = decoded.map(m => m.decimals);
  const netAmounts = decoded.map((m, i) => netOfTransferFee(m.transferFeeConfig ? selectEpochFee(m.transferFeeConfig, epoch) : null, BigInt(seedAmounts[i].toString())));
  netAmounts.forEach((net, i) => {
    if (net >= BigInt(virtualBalances[i].toString())) throw new Error(`net seedAmounts[${i}] must stay below virtualBalances[${i}] (VirtualBalanceNotAboveActual, 6104)`);
    if (!seedAmounts[i].isZero() && net === 0n) throw new Error(`seedAmounts[${i}] has zero net credit (AmountFullyConsumedByTransferFee)`);
  });
  const [poolPda] = derivePoolPda(programId, config, poolId);
  const [lpMint] = deriveLpMint(programId, poolPda);
  const [existingPool, existingLpMint, configInfo] = await connection.getMultipleAccountsInfo([poolPda, lpMint, config], "confirmed");
  // A pre-funded (system-owned, data-less) address is fine: Anchor `init`
  // absorbs the lamports. Anything else at the pool / LP mint address is
  // either our own earlier deploy or a squat — refuse before building.
  for (const [what, info] of [["Pool", existingPool], ["LP mint", existingLpMint]] as const) {
    if (!info) continue;
    const addr = what === "Pool" ? poolPda : lpMint;
    if (info.owner.equals(programId) || (what === "LP mint" && info.owner.equals(lpTokenProgram))) {
      throw new Error(`${what} ${addr.toBase58()} already exists; choose another pool_id`);
    }
    if (!info.owner.equals(SystemProgram.programId) || info.data.length > 0) {
      throw new Error(`${what} address ${addr.toBase58()} is occupied by a foreign account; choose another pool_id`);
    }
  }
  // Each pre-funded address costs `initialize_pool` two more System frames.
  const prefundedAccounts = [existingPool, existingLpMint].filter((info) => !!info).length;
  const initTrace = INIT_POOL_TRACE + 2 * prefundedAccounts;
  if (!configInfo || !configInfo.owner.equals(programId)) throw new Error("Invalid pool config owner or missing config");
  if (configInfo.data.length !== POOL_CONFIG_LEN || !configInfo.data.subarray(0, 8).equals(POOL_CONFIG_DISCRIMINATOR)) {
    throw new Error("Invalid pool config layout");
  }
  const expectedIdentity: ExpectedPoolIdentity = {
    programId, config, poolId: BigInt(poolId.toString()), poolAdmin: payer,
    mints: [...mints], tokenPrograms: [...tokenPrograms], weights: weights.map((w) => BigInt(w.toString())),
    swapFeeRate,
    swapsEnabled: swapsEnabledAtLaunch,
  };

  const vaults = mints.map((m, i) => deriveAta(poolPda, m, tokenPrograms![i]));
  const userTokenAccounts = mints.map((m, i) => deriveAta(payer, m, tokenPrograms![i]));
  const userLpAccount = deriveAta(payer, lpMint, lpTokenProgram);

  const nativeSlice = requireHookSlice(cfg, { address: poolPda, hook: hookConfig ? { ...hookConfig, active: true, disabled: false } as any : undefined }, params.hookAccounts, "seed_liquidity");
  const resolutionSnapshots: AtomicDeployResult["seedSnapshot"]["resolutionSnapshots"] = [];
  const readAccounts: AccountReader["getMultipleAccountsInfo"] = async (keys, commitment) => {
    const infos = await connection.getMultipleAccountsInfo(keys, commitment);
    return keys.map((address, i) => {
      const info = infos[i];
      if (!info) { resolutionSnapshots.push({ address, missing: true }); return null; }
      const data = Buffer.from(info.data);
      resolutionSnapshots.push({ address, owner: info.owner, data: Buffer.from(data), executable: info.executable });
      return { ...info, data };
    });
  };
  const reader: AccountReader = {
    getMultipleAccountsInfo: readAccounts,
    getAccountInfo: async (key, commitment) => (await readAccounts([key], commitment))[0],
  };
  const legs = mints.flatMap((mint, i) => seedAmounts[i].isZero() ? [] : [{ mint, tokenProgram: tokenPrograms[i], source: userTokenAccounts[i], destination: vaults[i], authority: payer, amount: BigInt(seedAmounts[i].toString()), destinationCreatedInTx: true, destinationOwner: poolPda }]);
  if (nativeSlice.length) {
    const infos = await readAccounts(nativeSlice.map(m => m.pubkey), "confirmed");
    if (!infos[0]?.executable) throw new Error("Native hook program must be executable");
    nativeSlice.slice(2).forEach((m, i) => { if (m.isWritable && !infos[i + 2]?.owner.equals(nativeSlice[0].pubkey)) throw new Error("Writable native hook extras must be hook-owned"); });
  }
  const resolved = await resolveTransferExtraAccounts(reader, legs, snapshots, [payer, poolPda, lpMint, userLpAccount, ...nativeSlice.map(m => m.pubkey)]);
  const supplied = params.seedExtraAccounts;
  if (supplied && (supplied.length !== resolved.length || supplied.some((m, i) => !m.pubkey.equals(resolved[i].pubkey) || m.isSigner !== resolved[i].isSigner || m.isWritable !== resolved[i].isWritable))) throw new Error("seedExtraAccounts do not match exact resolved Token-2022 tail");
  const seedExtras = [...nativeSlice, ...resolved];
  const memoTrace = resolved.some(m => m.pubkey.equals(MEMO_PROGRAM_ID)) ? legs.filter(l => l.tokenProgram.equals(TOKEN_2022_PROGRAM_ID)).length : 0;
  // Registration always invokes a configured native hook, independently of
  // its swap/add flags. Seed hooks only run in the seed-bearing transaction.
  const hasRegistrationHook = !!hookConfig;
  const hasSeedHooks = !!(hookConfig && (hookConfig.flags & (HOOK_FLAGS.BEFORE_ADD_LIQUIDITY | HOOK_FLAGS.AFTER_ADD_LIQUIDITY))) || decoded.some((m, i) => !seedAmounts[i].isZero() && m.transferHook?.programId && !m.transferHook.programId.equals(PublicKey.default));
  const externalTrace = params.externalCpiTraceBudget ?? 0;
  if (!Number.isSafeInteger(externalTrace) || externalTrace < 0 || ((hasRegistrationHook || hasSeedHooks) && externalTrace === 0)) throw new Error("externalCpiTraceBudget required for external hooks, including OnRegister (runtime trace cannot be inferred)");

  // ── Instruction pieces ──────────────────────────────────────────────────

  const initIx = buildInitializePoolIx(cfg, {
    payer, configKey: config, poolId, tokens: mints,
    weightsBps: weights.map((w) => w.toNumber()), virtualBalances, swapFeeRate,
    lpTokenProgram, lpMetadata, creatorFeeBps, depositFeeBps, withdrawFeeBps, hookConfig, hookAccounts, tokenDecimals,
    lpTransferFeeBps: params.lpTransferFeeBps ?? 0,
  });

  // Vaults are plain ATAs owned by the pool PDA and are NOT created by
  // `initialize_pool` — `seed_liquidity` transfers into them directly, so
  // they must exist by the time it runs. Idempotent; they do not depend on
  // the pool account existing, which is what makes the spill possible.
  const vaultAtaIxs = mints.map((m, i) =>
    createAssociatedTokenAccountIdempotentInstruction(payer, vaults[i], poolPda, m, tokenPrograms![i]),
  );
  // `user_lp_account` is a typed InterfaceAccount — it must already exist.
  // It cannot move ahead of `initialize_pool`: the LP mint is created there.
  const lpAtaIx = createAssociatedTokenAccountIdempotentInstruction(payer, userLpAccount, payer, lpMint, lpTokenProgram);

  // v6.1 (T9): a hooked pool's seed carries the hook slice.
  const seedIx = buildSeedLiquidityRawIx(cfg, {
    pool: poolPda, lpMint, userLpAccount, user: payer, mints, tokenPrograms,
    userTokenAccounts, vaults, amounts: seedAmounts, lpAmount: initialLpSupply, lpTokenProgram,
    extraAccounts: seedExtras,
  });

  // Paused launch: the pause rides in the SAME transaction as the seed.
  const tailIxs: TransactionInstruction[] = swapsEnabledAtLaunch
    ? []
    : [buildSetSwapsEnabledIx(cfg, config, poolPda, payer, false)];

  // ── ALT contents ────────────────────────────────────────────────────────
  const uniqueTokenPrograms = dedupe(tokenPrograms);
  const candidates: PublicKey[] = dedupe([
    ...vaults,
    ...userTokenAccounts,
    ...mints,
    ...seedExtras.map((a) => a.pubkey),
    poolPda,
    lpMint,
    userLpAccount,
    config,
    ...uniqueTokenPrograms,
    lpTokenProgram,
    SystemProgram.programId,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  ]).filter((k) => !k.equals(payer));

  const blockhashInfo = params.blockhash
    ? { blockhash: params.blockhash, lastValidBlockHeight: 0 }
    : await connection.getLatestBlockhash();
  const { blockhash } = blockhashInfo;
  let { lastValidBlockHeight } = blockhashInfo;
  if (!lastValidBlockHeight) {
    lastValidBlockHeight = (await connection.getBlockHeight()) + 150;
  }
  let recentSlot = params.recentSlot;

  const extraCb = (withCb: boolean) => (withCb ? 1 : 0) + (params.computeUnitPrice !== undefined ? 1 : 0);

  function budgetIxs(withCb: boolean, dontFront: boolean): TransactionInstruction[] {
    const ixs: TransactionInstruction[] = [];
    if (withCb) {
      const ix = ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit });
      if (dontFront) ix.keys.push({ pubkey: JITO_DONT_FRONT, isSigner: false, isWritable: false });
      ixs.push(ix);
    }
    if (params.computeUnitPrice !== undefined) {
      ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: params.computeUnitPrice }));
    }
    return ixs;
  }

  /** Default CU (200k per top-level ix, capped) still covers the deploy without an explicit budget? */
  const defaultBudgetCovers = (topLevel: number) => Math.min(1_400_000, 200_000 * topLevel) >= computeUnitLimit;

  type Built = {
    layout: DeployLayout;
    transactions: VersionedTransaction[];
    instructions: TransactionInstruction[][];
    altAddress: PublicKey | null;
    altAddresses: PublicKey[];
    txSizes: number[];
    traces: number[];
    accountCount: number;
    vaultAtasInTx1: number;
    computeBudgetInTx2: boolean;
  };

  // ── Log estimate ────────────────────────────────────────────────────────
  const logDeploy: DeployLogParams = {
    tokenCount: n, lpMetadata, fundedLegs: legs.length, memoLegs: memoTrace,
    registrationHook: hasRegistrationHook, seedHooks: hasSeedHooks, prefundedAccounts,
  };
  /** Estimated log of one deploy transaction; `Infinity` for an instruction the estimate does not model. */
  const txLogBytes = (ixs: TransactionInstruction[]): number => {
    const shape = { computeBudgetIxs: 0, ataCreates: 0, initializePool: false, seedLiquidity: false, setSwapsEnabled: false };
    for (const ix of ixs) {
      if (ix === initIx) shape.initializePool = true;
      else if (ix === seedIx) shape.seedLiquidity = true;
      else if (tailIxs.includes(ix)) shape.setSwapsEnabled = true;
      else if (ix.programId.equals(ComputeBudgetProgram.programId)) shape.computeBudgetIxs++;
      else if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) shape.ataCreates++;
      else return Infinity;
    }
    return estimateDeployLogBytes(logDeploy, shape);
  };

  // ── Layout search ───────────────────────────────────────────────────────
  //
  // Pass 0  — a single transaction without any lookup table.
  // Pass 0b — (log-budgeted search only) the vault ATAs in tx1, init + LP
  //           ATA + seed (+ pause) in tx2; no lookup table.
  // Pass 1  — ALT in tx1 (+ spilled vault ATAs), everything else in tx2.
  // Pass 2  — ALT in tx1, init (+ spilled vault ATAs) in tx2, ATAs + seed
  //           (+ pause) in tx3.
  //
  // `logBudget` (auto mode): every pass also requires the seed transaction's
  // estimated log ≤ the budget. `null`: the search as it was before the
  // budget existed — explicit layouts, and the auto fallback when no layout
  // meets the budget.
  const cbChoices = jitoDontFront ? [true] : [true, false];
  const seedTopLevel = (atas: number, withCb: boolean) => atas + 2 /* init + seed */ + tailIxs.length + extraCb(withCb);
  const seedTraceOf = (atas: number, withCb: boolean, withInit: boolean) =>
    (withInit ? initTrace : 0) + ATA_CREATE_TRACE * atas + seedTrace(n) + ((hasSeedHooks || (withInit && hasRegistrationHook)) ? externalTrace : 0) + memoTrace + tailIxs.length + extraCb(withCb);

  const searchLayouts = async (logBudget: number | null): Promise<Built | null> => {
    const fitsLog = (ixs: TransactionInstruction[]) => logBudget === null || txLogBytes(ixs) <= logBudget;

    if (layoutMode !== "alt") {
      for (const withCb of cbChoices) {
        const atas = n + 1;
        if (seedTraceOf(atas, withCb, true) > TRACE_BUDGET) continue;
        if (!withCb && !defaultBudgetCovers(seedTopLevel(atas, withCb))) continue;
        const ixs = [...budgetIxs(withCb, jitoDontFront), initIx, ...vaultAtaIxs, lpAtaIx, seedIx, ...tailIxs];
        if (!fitsLog(ixs)) continue;
        const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message();
        const size = v0WireSize(msg);
        if (size > SOLANA_TX_LIMIT) continue;
        if (withCb && size > SOLANA_TX_LIMIT - SIZE_HEADROOM) continue;
        return {
          layout: "single",
          transactions: [new VersionedTransaction(msg)],
          instructions: [ixs],
          altAddress: null,
          altAddresses: [],
          txSizes: [size],
          traces: [seedTraceOf(atas, withCb, true)],
          accountCount: v0AccountCount(msg),
          vaultAtasInTx1: 0,
          computeBudgetInTx2: withCb,
        };
      }
      if (layoutMode === "single") return null;
    }

    // Pass 0b — split: the vault ATAs need neither the pool nor a table, so
    // they go first and `initialize_pool` + seed stay atomic in tx2.
    if (logBudget !== null) {
      const ixs1 = [...vaultAtaIxs];
      const trace1 = ATA_CREATE_TRACE * n;
      const msg1 = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs1 }).compileToV0Message();
      const size1 = v0WireSize(msg1);
      const tx1Fits = trace1 <= TRACE_BUDGET && size1 <= SOLANA_TX_LIMIT;
      for (const withCb of tx1Fits ? cbChoices : []) {
        const trace2 = seedTraceOf(1 /* LP ATA */, withCb, true);
        if (trace2 > TRACE_BUDGET) continue;
        if (!withCb && !defaultBudgetCovers(seedTopLevel(1, withCb))) continue;
        const ixs2 = [...budgetIxs(withCb, jitoDontFront), initIx, lpAtaIx, seedIx, ...tailIxs];
        if (!fitsLog(ixs2)) continue;
        const msg2 = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs2 }).compileToV0Message();
        const size2 = v0WireSize(msg2);
        if (size2 > SOLANA_TX_LIMIT) continue;
        if (withCb && size2 > SOLANA_TX_LIMIT - SIZE_HEADROOM) continue;
        return {
          layout: "split",
          transactions: [new VersionedTransaction(msg1), new VersionedTransaction(msg2)],
          instructions: [ixs1, ixs2],
          altAddress: null,
          altAddresses: [],
          txSizes: [size1, size2],
          traces: [trace1, trace2],
          accountCount: Math.max(v0AccountCount(msg1), v0AccountCount(msg2)),
          vaultAtasInTx1: n,
          computeBudgetInTx2: withCb,
        };
      }
    }

    if (recentSlot === undefined) recentSlot = await connection.getSlot("finalized");

    // Pass 1 — two transactions (init + ATAs + seed together in tx2).
    for (let spill = 0; spill <= n; spill++) {
      for (const withCb of cbChoices) {
        const ataInTx2 = n + 1 - spill;
        const trace2 = seedTraceOf(ataInTx2, withCb, true);
        if (trace2 > TRACE_BUDGET) continue;
        if (!withCb && !defaultBudgetCovers(seedTopLevel(ataInTx2, withCb))) continue;
        const ixs2 = [...budgetIxs(withCb, jitoDontFront), initIx, ...vaultAtaIxs.slice(spill), lpAtaIx, seedIx, ...tailIxs];
        if (!fitsLog(ixs2)) continue;
        const c = compileAgainstAlt(spill, [ixs2]);
        if (!c) continue;
        if (withCb && c.sizes[0] > SOLANA_TX_LIMIT - SIZE_HEADROOM) continue;
        return {
          layout: "alt-1",
          transactions: [c.tx1, c.followUps[0]],
          instructions: [c.ixs1, ixs2],
          altAddress: c.altAddress,
          altAddresses: c.altAddresses,
          txSizes: [c.size1, c.sizes[0]],
          traces: [2 + ATA_CREATE_TRACE * spill, trace2],
          accountCount: c.accountCount,
          vaultAtasInTx1: spill,
          computeBudgetInTx2: withCb,
        };
      }
    }
    if (!allowSplit) return null;

    // Pass 2 — three transactions: `initialize_pool` gets its own packet
    // (tx2, with the vault ATAs the seed transaction cannot afford
    // trace-wise or log-wise), ATAs + seed (+ pause) follow in tx3. tx2
    // carries init FIRST, so its events lead its log whatever follows.
    for (let spill = 0; spill <= n; spill++) {
      for (const withCb of cbChoices) {
        const trace2 = initTrace + (hasRegistrationHook ? externalTrace : 0) + ATA_CREATE_TRACE * spill + extraCb(withCb);
        const ataInTx3 = n + 1 - spill;
        const trace3 = seedTraceOf(ataInTx3, withCb, false);
        if (trace2 > TRACE_BUDGET || trace3 > TRACE_BUDGET) continue;
        const topLevel3 = ataInTx3 + 1 + tailIxs.length + extraCb(withCb);
        if (!withCb && !defaultBudgetCovers(topLevel3)) continue;
        const ixs2 = [...budgetIxs(withCb, false), initIx, ...vaultAtaIxs.slice(0, spill)];
        const ixs3 = [...budgetIxs(withCb, jitoDontFront), ...vaultAtaIxs.slice(spill), lpAtaIx, seedIx, ...tailIxs];
        if (!fitsLog(ixs3)) continue;
        const c = compileAgainstAlt(0, [ixs2, ixs3]);
        if (!c) continue;
        return {
          layout: "alt-2",
          transactions: [c.tx1, c.followUps[0], c.followUps[1]],
          instructions: [c.ixs1, ixs2, ixs3],
          altAddress: c.altAddress,
          altAddresses: c.altAddresses,
          txSizes: [c.size1, c.sizes[0], c.sizes[1]],
          traces: [2, trace2, trace3],
          accountCount: c.accountCount,
          vaultAtasInTx1: spill,
          computeBudgetInTx2: withCb,
        };
      }
    }
    return null;
  };

  // Auto: the smallest layout whose seed transaction meets the log budget;
  // none (hook code in the seed, or nothing fits the packet / trace limits
  // under the budget) → the budget-free search, so nothing that built before
  // the budget existed stops building. The seed (+ pause) alone bounds every
  // layout's seed transaction from below: past the budget, skip straight on.
  // A native hook runs OnRegister inside `initialize_pool` (unknown log):
  // such deploys keep the layouts they had (init and seed together where
  // they fit) rather than being moved to a three-transaction `alt-2` — the
  // result reports the unknown estimate, and an indexer reads a cut seed
  // from its instructions anyway.
  const budgeted = layoutMode === "auto" && !hasRegistrationHook && txLogBytes([seedIx, ...tailIxs]) <= SEED_LOG_BUDGET
    ? await searchLayouts(SEED_LOG_BUDGET)
    : null;
  const bestLayout = budgeted ?? await searchLayouts(null);

  if (!bestLayout) {
    throw new Error(
      `no deploy layout fits for n=${n} (packet limit ${SOLANA_TX_LIMIT} B, ` +
        `instruction trace budget ${TRACE_BUDGET}, layout=${layoutMode}, allowSplit=${allowSplit})`,
    );
  }

  /**
   * Compile tx1 (ALT create + extend with the largest candidate prefix that
   * fits + `spillIntoTx1` vault ATA creations) and every follow-up
   * transaction against the not-yet-existing table. Returns null when no
   * table prefix lets all of them fit.
   */
  function compileAgainstAlt(spillIntoTx1: number, followUps: TransactionInstruction[][]) {
    for (let k = candidates.length; k >= 0; k--) {
      const chosen = candidates.slice(0, k);
      const [createIx, tableAddress] = AddressLookupTableProgram.createLookupTable({
        authority: payer,
        payer,
        recentSlot: recentSlot!,
      });
      const ixs1: TransactionInstruction[] = [createIx];
      if (chosen.length > 0) {
        ixs1.push(AddressLookupTableProgram.extendLookupTable({ payer, authority: payer, lookupTable: tableAddress, addresses: chosen }));
      }
      ixs1.push(...vaultAtaIxs.slice(0, spillIntoTx1));

      const msg1 = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs1 }).compileToV0Message();
      const size1 = v0WireSize(msg1);
      if (size1 > SOLANA_TX_LIMIT) continue;

      // The table does not exist on chain yet, so the follow-ups are
      // compiled against a locally-constructed view of what tx1 writes.
      const alt = new AddressLookupTableAccount({
        key: tableAddress,
        state: {
          deactivationSlot: BigInt("0xffffffffffffffff"),
          lastExtendedSlot: 0,
          lastExtendedSlotStartIndex: 0,
          authority: payer,
          addresses: chosen,
        },
      });
      const msgs = followUps.map((ixs) =>
        new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message([alt]),
      );
      const sizes = msgs.map(v0WireSize);
      // Fewer table entries only make the follow-ups larger: give up.
      if (sizes.some((sz) => sz > SOLANA_TX_LIMIT)) return null;
      return {
        altAddress: tableAddress,
        altAddresses: chosen,
        tx1: new VersionedTransaction(msg1),
        ixs1,
        size1,
        followUps: msgs.map((m) => new VersionedTransaction(m)),
        sizes,
        accountCount: Math.max(...msgs.map(v0AccountCount)),
      };
    }
    return null;
  }

  const txSizes = bestLayout.txSizes;
  const estimatedSeedTxLogBytes = txLogBytes(bestLayout.instructions[bestLayout.instructions.length - 1]);
  const result: AtomicDeployResult = {
    transactions: bestLayout.transactions,
    instructions: bestLayout.instructions,
    layout: bestLayout.layout,
    seedTxIndex: bestLayout.transactions.length as 1 | 2 | 3,
    poolTxCount: bestLayout.layout === "alt-2" ? 2 : 1,
    poolPda,
    lpMint,
    altAddress: bestLayout.altAddress,
    poolId,
    vaults,
    userTokenAccounts,
    userLpAccount,
    tokenPrograms,
    altAddresses: bestLayout.altAddresses,
    blockhash,
    lastValidBlockHeight,
    txSizes,
    sizes: { tx1: txSizes[0], tx2: txSizes[1], tx3: txSizes[2] },
    traces: bestLayout.traces,
    expectedIdentity,
    seedSnapshot: { epoch, mints: snapshots, netAmounts, token2022Accounts: resolved, resolutionSnapshots },
    accountCount: bestLayout.accountCount,
    vaultAtasInTx1: bestLayout.vaultAtasInTx1,
    computeBudgetInTx2: bestLayout.computeBudgetInTx2,
    swapsEnabledAtLaunch,
    estimatedSeedTxLogBytes,
    seedLogBudgetExceeded: estimatedSeedTxLogBytes > SEED_LOG_BUDGET,
  };
  if (jitoDontFront) assertDontFrontReadOnly(result.transactions[result.transactions.length - 1]);
  return result;
}

/**
 * The `jitodontfront…` marker must be referenced read-only and never as a
 * signer: a writable reference would make the (non-existent) account a
 * write lock and could be rejected by the runtime. Throws otherwise.
 */
export function assertDontFrontReadOnly(tx: VersionedTransaction): void {
  const msg = tx.message;
  const idx = msg.staticAccountKeys.findIndex((k) => k.equals(JITO_DONT_FRONT));
  if (idx < 0) throw new Error("jitodontfront account missing from the static keys");
  if (msg.isAccountWritable(idx)) throw new Error("jitodontfront account must be read-only");
  if (msg.isAccountSigner(idx)) throw new Error("jitodontfront account must not be a signer");
}

// ─── Sending ─────────────────────────────────────────────────────────────────

/**
 * Land a signed `[tx]`, `[tx1, tx2]` or `[tx1, tx2, tx3]` set over plain RPC.
 *
 * Every layout but `single` starts with a preparation transaction (the ALT
 * creation in alt-1 / alt-2, the vault ATAs in split): it is confirmed
 * first, then the rest go out in order. After an ALT the sender also waits
 * for the slot to advance: a table is invisible to the runtime during the
 * slot it was extended in (split references no table and does not wait).
 * The created pool is verified against the signed intent
 * (`verifyCreatedPool`) right after the transaction carrying
 * `initialize_pool` (always the first one after the preparation) lands —
 * before the seed goes out in the alt-2 layout, before reporting success
 * otherwise.
 */
export async function sendAtomicDeploy(
  connection: DeploySendConnection | Connection,
  signed: VersionedTransaction[],
  ctx: Pick<AtomicDeployResult, "blockhash" | "lastValidBlockHeight" | "poolPda" | "expectedIdentity"> &
    Partial<Pick<AtomicDeployResult, "altAddress" | "layout">>,
): Promise<SendDeployResult> {
  if (signed.length < 1 || signed.length > 3) {
    throw new Error(`expected 1..3 transactions, got ${signed.length}`);
  }
  const conn = connection as DeploySendConnection;
  const hasPreparation = ctx.layout ? ctx.layout !== "single" : signed.length > 1;
  const confirmOpts = { blockhash: ctx.blockhash, lastValidBlockHeight: ctx.lastValidBlockHeight };
  const signatures: string[] = [];
  let first = 0;

  if (hasPreparation) {
    const sig1 = await conn.sendRawTransaction(signed[0].serialize(), { skipPreflight: false });
    const confirmation1 = await conn.confirmTransaction({ signature: sig1, ...confirmOpts }, "confirmed");
    if (confirmation1.value.err) throw new Error(`Deploy preparation failed: ${JSON.stringify(confirmation1.value.err)}`);
    signatures.push(sig1);
    if (ctx.layout !== "split") await waitForNextSlot(conn);
    first = 1;
  }

  for (let i = first; i < signed.length; i++) {
    const sig = await conn.sendRawTransaction(signed[i].serialize(), { skipPreflight: false });
    const confirmation = await conn.confirmTransaction({ signature: sig, ...confirmOpts }, "confirmed");
    if (confirmation.value.err) {
      const what = signed.length - first === 1
        ? "Atomic pool creation/seed"
        : i === first ? "Pool creation" : "Seed deposit";
      throw new Error(`${what} failed: ${JSON.stringify(confirmation.value.err)}`);
    }
    signatures.push(sig);
    // Verify the created pool before funding it (alt-2) / before reporting.
    if (i === first) await verifyCreatedPool(conn, ctx.poolPda, { ...ctx.expectedIdentity, swapsEnabled: undefined });
  }
  // Final state (incl. the launch flag) against the signed intent.
  await verifyCreatedPool(conn, ctx.poolPda, ctx.expectedIdentity);

  const computeUnits: (number | undefined)[] = [];
  for (const sig of signatures) computeUnits.push(await computeUnitsOf(conn, sig));
  return { signatures, computeUnits };
}

/** Alias (reference-implementation name). */
export const sendSignedDeploy = sendAtomicDeploy;

/** Block until the confirmed slot strictly exceeds the current one. */
export async function waitForNextSlot(connection: Pick<DeploySendConnection, "getSlot">, pollMs = 150, maxPolls = 100): Promise<void> {
  const start = await connection.getSlot("confirmed");
  for (let i = 0; i < maxPolls; i++) {
    if ((await connection.getSlot("confirmed")) > start) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error("slot did not advance");
}

export async function computeUnitsOf(
  connection: Pick<DeploySendConnection, "getTransaction">,
  signature: string,
  pollMs = 400,
  maxPolls = 12,
): Promise<number | undefined> {
  for (let i = 0; i < maxPolls; i++) {
    const tx = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (tx?.meta) return tx.meta.computeUnitsConsumed ?? undefined;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return undefined;
}

/**
 * The transactions to put in a Jito bundle: every pool transaction, never
 * the preparation one (the ALT in alt-1 / alt-2, the vault ATAs in split) —
 * land that over RPC first. For split the bundle is the single
 * init + seed transaction.
 */
export function bundleTransactions(result: Pick<AtomicDeployResult, "transactions" | "layout">): VersionedTransaction[] {
  return result.layout === "single" ? result.transactions : result.transactions.slice(1);
}

/** The hook slice accounts a deploy carries (for callers that inspect the init / seed instructions). */
export function deployHookAccounts(params: Pick<AtomicDeployParams, "hookConfig" | "hookAccounts">): AccountMeta[] {
  return params.hookConfig ? (params.hookAccounts ?? []) : [];
}

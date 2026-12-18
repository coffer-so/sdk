/**
 * `deposit_single_token_planned` / rc5 `deposit_single_token_routed` instruction
 * builders (browser-safe, no RPC). Both entry points share accounts and args.
 *
 * Account layout (`DepositSingleTokenDirect` + remaining accounts):
 *   [pool w, lp_mint w, user_lp w, user s, coffer_pool_program, lp_token_program]
 *   + [mint_i, user_token_i w, vault_i w] × N
 *   + exactly 0 or 1 token program (the pool program that is NOT the LP program)
 *   + hook/memo extras (never signers, never a core account)
 */
import { sha256 } from "@noble/hashes/sha256";
import { AccountMeta, ComputeBudgetProgram, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { CofferConfig } from "../../config";
import { PoolInfo } from "../../types/pool";
import { requireHookSlice } from "../../utils/hooks";
import type { PlannedZapExtraAccounts } from "./PlannedZapClient";
import { deriveAta, poolLpTokenProgram } from "../../utils/pda";

/** Anchor discriminator of `deposit_single_token_planned`, pinned against the v6 IDL. */
export const PLANNED_ZAP_DISCRIMINATOR_HEX = "fc0a53ee02ee4b1a";
const DISCRIMINATOR = Buffer.from(sha256(new TextEncoder().encode("global:deposit_single_token_planned"))).subarray(0, 8);
if (DISCRIMINATOR.toString("hex") !== PLANNED_ZAP_DISCRIMINATOR_HEX) {
  throw new Error("deposit_single_token_planned discriminator drifted from the pinned v6 value");
}

/**
 * rc5: Anchor discriminator of `deposit_single_token_routed` — the same accounts
 * and Borsh arguments as `deposit_single_token_planned`, executed as ONE
 * coffer-pool `swap_route_join_v1` CPI instead of k `swap` CPIs + `add_liquidity`.
 */
export const ROUTED_ZAP_DISCRIMINATOR_HEX = "f782dde3cee774af";
const ROUTED_DISCRIMINATOR = Buffer.from(sha256(new TextEncoder().encode("global:deposit_single_token_routed"))).subarray(0, 8);
if (ROUTED_DISCRIMINATOR.toString("hex") !== ROUTED_ZAP_DISCRIMINATOR_HEX) {
  throw new Error("deposit_single_token_routed discriminator drifted from the pinned rc5 value");
}

/**
 * rc5: heap frame a routed transaction MUST request. One pool invocation runs
 * every leg and the join; at N10 that exceeds the default 32 KiB bump heap (the
 * pool's upward bump allocator makes the requested frame usable).
 */
export const ROUTED_ZAP_HEAP_FRAME_BYTES = 64 * 1024;

/** Which STLD entry point a direct (user-account) zap uses. */
export type DirectZapRoute = "planned" | "routed";

/** Runtime maximum requested by a planned zap. Simulate the exact route: N10 surge/hooks/guards can exceed this budget. */
export const PLANNED_ZAP_CU_LIMIT = 1_400_000;
export const PLANNED_ZAP_MIN_TOKENS = 2;
export const PLANNED_ZAP_MAX_TOKENS = 10;

const U64_MAX = (1n << 64n) - 1n;
function u64(value: bigint, label: string): Buffer {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) throw new Error(`${label}: expected a u64 bigint`);
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
}
function i64(value: bigint, label: string): Buffer {
  if (typeof value !== "bigint" || value < -(1n << 63n) || value >= 1n << 63n) throw new Error(`${label}: expected an i64 bigint`);
  const out = Buffer.alloc(8);
  out.writeBigInt64LE(value);
  return out;
}

/** `plan::AllocationPlan` (Borsh: `Vec<u64>`, `[u8; 32]`, `i64`, `u64`). */
export interface AllocationPlan {
  allocations: bigint[];
  expectedState: Uint8Array;
  quotedAt: bigint;
  validUntilSlot: bigint;
}

/** Borsh body of the plan (after `amount_in`, `token_in_index`, `minimum_lp_amount`). */
export function encodeAllocationPlan(plan: AllocationPlan): Buffer {
  if (plan.expectedState.length !== 32) throw new Error("AllocationPlan.expectedState must be 32 bytes");
  const count = Buffer.alloc(4);
  count.writeUInt32LE(plan.allocations.length);
  return Buffer.concat([
    count,
    ...plan.allocations.map((a, i) => u64(a, `allocations[${i}]`)),
    Buffer.from(plan.expectedState),
    i64(plan.quotedAt, "quotedAt"),
    u64(plan.validUntilSlot, "validUntilSlot"),
  ]);
}

export interface PlannedZapAccounts {
  pool: PublicKey;
  lpMint: PublicKey;
  userLpAccount: PublicKey;
  user: PublicKey;
  cofferPoolProgram: PublicKey;
  lpTokenProgram: PublicKey;
  mints: PublicKey[];
  userTokenAccounts: PublicKey[];
  vaults: PublicKey[];
  tokenPrograms: PublicKey[];
  /** Resolved hook/memo union for every transfer of the route; no signers, no core accounts. */
  extraAccounts?: AccountMeta[];
}

/** Derive the account set for `user` from a synced pool (ATAs for every slot and the LP mint). */
export function plannedZapAccounts(cfg: CofferConfig, pool: PoolInfo, user: PublicKey, tails: PlannedZapExtraAccounts = {}): PlannedZapAccounts {
  if (Array.isArray(tails)) throw new Error("Ambiguous extraAccounts: pass explicit hookAccounts / token2022Accounts");
  const native = requireHookSlice(cfg, pool, tails.hookAccounts, "deposit_single_token_planned");
  const lpTokenProgram = poolLpTokenProgram(pool);
  return {
    pool: pool.address,
    lpMint: pool.lpMint,
    userLpAccount: deriveAta(user, pool.lpMint, lpTokenProgram),
    user,
    cofferPoolProgram: cfg.programs.cofferPool,
    lpTokenProgram,
    mints: pool.tokens.map((t) => t.mint),
    userTokenAccounts: pool.tokens.map((t) => deriveAta(user, t.mint, t.tokenProgram)),
    vaults: pool.tokens.map((t) => t.vault),
    tokenPrograms: pool.tokens.map((t) => t.tokenProgram),
    extraAccounts: [...native, ...(tails.token2022Accounts ?? [])],
  };
}

export interface PlannedZapArgs {
  amountIn: bigint;
  tokenInIndex: number;
  minimumLp: bigint;
  plan: AllocationPlan;
}

export function buildPlannedZapIx(cfg: CofferConfig, accounts: PlannedZapAccounts, args: PlannedZapArgs): TransactionInstruction {
  return buildDirectZapIx(cfg, accounts, args, "planned");
}

/**
 * rc5 `deposit_single_token_routed`: byte-for-byte `buildPlannedZapIx` (same
 * keys, same Borsh body) with the routed discriminator. The transaction must
 * also carry `ComputeBudgetProgram.requestHeapFrame({ bytes: ROUTED_ZAP_HEAP_FRAME_BYTES })`
 * and a compute unit limit (see `routedZapComputeBudgetIxs`).
 */
export function buildRoutedZapIx(cfg: CofferConfig, accounts: PlannedZapAccounts, args: PlannedZapArgs): TransactionInstruction {
  return buildDirectZapIx(cfg, accounts, args, "routed");
}
/** Alias matching the contracts' client naming (`buildPlannedZapInstruction`). */
export const buildRoutedZapInstruction = buildRoutedZapIx;

/** `[setComputeUnitLimit(units), requestHeapFrame(64 KiB)]` — the compute-budget prefix of a routed zap. */
export function routedZapComputeBudgetIxs(units: number = PLANNED_ZAP_CU_LIMIT): TransactionInstruction[] {
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units }),
    ComputeBudgetProgram.requestHeapFrame({ bytes: ROUTED_ZAP_HEAP_FRAME_BYTES }),
  ];
}

/** Either direct-zap entry point; identical keys and argument bytes, only the discriminator differs. */
export function buildDirectZapIx(cfg: CofferConfig, accounts: PlannedZapAccounts, args: PlannedZapArgs, route: DirectZapRoute): TransactionInstruction {
  if (route !== "planned" && route !== "routed") throw new Error(`direct zap: unknown route ${String(route)}`);
  const label = route === "routed" ? "deposit_single_token_routed" : "deposit_single_token_planned";
  const n = accounts.mints.length;
  if (n < PLANNED_ZAP_MIN_TOKENS || n > PLANNED_ZAP_MAX_TOKENS ||
      [accounts.userTokenAccounts, accounts.vaults, accounts.tokenPrograms, args.plan.allocations].some((a) => a.length !== n)) {
    throw new Error(`${label}: requires 2..10 consistently ordered token slots`);
  }
  if (!Number.isInteger(args.tokenInIndex) || args.tokenInIndex < 0 || args.tokenInIndex >= n) throw new Error(`${label}: invalid tokenInIndex`);
  if (args.amountIn <= 0n) throw new Error(`${label}: amountIn must be positive`);
  if (args.minimumLp <= 0n) throw new Error(`${label}: minimumLp must be positive (the only slippage guard on the route)`);
  if (args.plan.expectedState.length !== 32) throw new Error(`${label}: expectedState must be 32 bytes`);
  if (args.plan.allocations.reduce((sum, v) => sum + v, 0n) !== args.amountIn) throw new Error(`${label}: allocations must sum to amountIn`);
  const programAllowed = (p: PublicKey) => p.equals(TOKEN_PROGRAM_ID) || p.equals(TOKEN_2022_PROGRAM_ID);
  if (![accounts.lpTokenProgram, ...accounts.tokenPrograms].every(programAllowed)) throw new Error(`${label}: unsupported token program`);
  if (new Set(accounts.mints.map((k) => k.toBase58())).size !== n) throw new Error(`${label}: duplicate mint`);
  if (accounts.mints.some((m) => m.equals(accounts.lpMint))) throw new Error(`${label}: a pool mint cannot be the LP mint`);

  const meta = (pubkey: PublicKey, isWritable = false, isSigner = false): AccountMeta => ({ pubkey, isWritable, isSigner });
  const keys: AccountMeta[] = [
    meta(accounts.pool, true), meta(accounts.lpMint, true), meta(accounts.userLpAccount, true),
    meta(accounts.user, false, true), meta(accounts.cofferPoolProgram), meta(accounts.lpTokenProgram),
  ];
  for (let i = 0; i < n; i++) keys.push(meta(accounts.mints[i]), meta(accounts.userTokenAccounts[i], true), meta(accounts.vaults[i], true));
  // Exactly the token programs the pool uses that differ from the LP program: at most one.
  const others = [...new Map(accounts.tokenPrograms.filter((p) => !p.equals(accounts.lpTokenProgram)).map((p) => [p.toBase58(), p])).values()];
  if (others.length > 1) throw new Error(`${label}: more than one non-LP token program`);
  for (const program of others) keys.push(meta(program));
  const forbidden = new Set([accounts.user, accounts.pool, accounts.lpMint, accounts.userLpAccount].map((k) => k.toBase58()));
  const seen = new Set<string>();
  for (const extra of accounts.extraAccounts ?? []) {
    if (extra.isSigner || forbidden.has(extra.pubkey.toBase58())) throw new Error(`${label}: the extension tail cannot carry signers or core accounts`);
    if (seen.has(extra.pubkey.toBase58())) throw new Error(`${label}: duplicate extra account ${extra.pubkey.toBase58()}`);
    seen.add(extra.pubkey.toBase58());
    keys.push(meta(extra.pubkey, extra.isWritable));
  }
  const data = Buffer.concat([
    route === "routed" ? ROUTED_DISCRIMINATOR : DISCRIMINATOR,
    u64(args.amountIn, "amountIn"), Buffer.from([args.tokenInIndex]), u64(args.minimumLp, "minimumLp"),
    encodeAllocationPlan(args.plan),
  ]);
  return new TransactionInstruction({ programId: cfg.programs.singleTokenLiquidity, keys, data });
}

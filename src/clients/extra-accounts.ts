/**
 * Per-instruction transfer legs → remaining-account tail, for the v6
 * swap / add_liquidity / remove_liquidity builders. Only pools holding a
 * Token-2022 mint with an ARMED transfer hook, or a destination that
 * requires memos, produce a non-empty tail; classic pools resolve to `[]`
 * without any RPC read.
 */
import type { AccountMeta, PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import { PoolInfo } from "../types/pool";
import { AddLiquidityParams, RemoveLiquidityParams, SwapParams } from "../types/tx";
import { deriveAta } from "../utils/pda";
import { AccountReader, MintSnapshot, resolveTransferExtraAccounts, ResolveTransferExtraAccountsOptions, TransferLeg } from "../utils/transferProfile";
import { exitTransferAmounts } from "../math/surgeBucket";
import { fullyVestedLpSupplyOf, pricedLpSupplyOf } from "../math/lpTransferFee";
import { MathError } from "../math/fixedPoint";
import { tokenSurgeBucket } from "./quote-math";

const bi = (v: BN): bigint => BigInt(v.toString());

/** Whether any leg could need a tail at all (saves the RPC round trip). */
function needsResolution(pool: PoolInfo, indices: number[]): boolean {
  return indices.some((i) => pool.tokens[i]?.tokenProgram.equals(TOKEN_2022_PROGRAM_ID));
}

export interface ResolveExtraAccountsParams extends ResolveTransferExtraAccountsOptions {
  /**
   * Mint account snapshots for the pool's Token-2022 mints. Omit to fetch
   * them (one `getMultipleAccountsInfo`); pass the bytes a quote was taken
   * on to keep the tail consistent with that snapshot.
   */
  mintSnapshots?: MintSnapshot[];
  /**
   * Clock seconds the remove-liquidity payout is priced at (default: the
   * snapshot's `chainTimestamp`). Only read when the pool has a pending LP
   * burn stream, whose vested part the program excludes from the supply.
   */
  nowSeconds?: number;
}

async function mintSnapshots(reader: AccountReader, pool: PoolInfo, indices: number[], params: ResolveExtraAccountsParams): Promise<MintSnapshot[]> {
  const wanted = indices.filter((i) => pool.tokens[i].tokenProgram.equals(TOKEN_2022_PROGRAM_ID)).map((i) => pool.tokens[i].mint);
  if (params.mintSnapshots) return params.mintSnapshots;
  const infos = await reader.getMultipleAccountsInfo(wanted, params.commitment ?? "confirmed");
  return wanted.map((address, i) => {
    const info = infos[i];
    if (!info) throw new Error(`Mint account missing: ${address.toBase58()}`);
    return { address, owner: info.owner, data: info.data };
  });
}

function coreKeys(pool: PoolInfo, user: PublicKey): PublicKey[] {
  return [user, pool.address, pool.lpMint];
}

/**
 * Tail for `swap`: the user→vault_in transfer of `amountIn` and the
 * vault_out→user transfer of `amountOut` (the quoted vault debit; a hook
 * whose seeds depend on the amount needs the exact value, so pass the
 * quote's `amountOut`, not the slippage floor).
 */
export async function resolveSwapExtraAccounts(
  reader: AccountReader,
  pool: PoolInfo,
  params: Pick<SwapParams, "user" | "tokenInIndex" | "tokenOutIndex" | "amountIn"> & { amountOut: BN },
  options: ResolveExtraAccountsParams = {}
): Promise<AccountMeta[]> {
  const indices = [params.tokenInIndex, params.tokenOutIndex];
  if (!needsResolution(pool, indices)) return [];
  const inTok = pool.tokens[params.tokenInIndex], outTok = pool.tokens[params.tokenOutIndex];
  const legs: TransferLeg[] = [
    { mint: inTok.mint, tokenProgram: inTok.tokenProgram, source: deriveAta(params.user, inTok.mint, inTok.tokenProgram), destination: inTok.vault, authority: params.user, amount: bi(params.amountIn) },
    // The output ATA may not exist yet (first swap into this mint):
    // `buildSwapTx` prepends an idempotent create for it unless the caller
    // passes `createOutputAta: false` (and then creates it itself).
    { mint: outTok.mint, tokenProgram: outTok.tokenProgram, source: outTok.vault, destination: deriveAta(params.user, outTok.mint, outTok.tokenProgram), authority: pool.address, amount: bi(params.amountOut), destinationCreatedInTx: true, destinationOwner: params.user },
  ];
  return resolveTransferExtraAccounts(reader, legs, await mintSnapshots(reader, pool, indices, options), coreKeys(pool, params.user), options);
}

/**
 * Tail for `add_liquidity`: one user→vault transfer per leg with a positive
 * ceiling. The program debits the grossed-up credit, so pass the quote's
 * `chargedAmounts` as `tokenAmounts` when a hook's seeds depend on the amount.
 */
export async function resolveAddLiquidityExtraAccounts(
  reader: AccountReader,
  pool: PoolInfo,
  params: Pick<AddLiquidityParams, "user" | "tokenAmounts">,
  options: ResolveExtraAccountsParams = {}
): Promise<AccountMeta[]> {
  const indices = params.tokenAmounts.flatMap((a, i) => (a.gt(new BN(0)) ? [i] : []));
  if (!needsResolution(pool, indices)) return [];
  const legs: TransferLeg[] = indices.map((i) => {
    const t = pool.tokens[i];
    return { mint: t.mint, tokenProgram: t.tokenProgram, source: deriveAta(params.user, t.mint, t.tokenProgram), destination: t.vault, authority: params.user, amount: bi(params.tokenAmounts[i]) };
  });
  return resolveTransferExtraAccounts(reader, legs, await mintSnapshots(reader, pool, indices, options), coreKeys(pool, params.user), options);
}

/**
 * Tail for `remove_liquidity`: one vault→user transfer per leg with a
 * positive proportional payout at the synced state, priced on the same
 * supply and exit-fee rule as `quoteRemove` (`exitTransferAmounts` at
 * `pricedLpSupplyOf`), plus every slot that starts paying while a pending
 * LP burn stream vests up to execution. A refused exit (`ExitPaysNothing`,
 * …) throws.
 */
export async function resolveRemoveLiquidityExtraAccounts(
  reader: AccountReader,
  pool: PoolInfo,
  params: Pick<RemoveLiquidityParams, "user" | "lpAmount">,
  options: ResolveExtraAccountsParams = {}
): Promise<AccountMeta[]> {
  // The program pays exits on the PRICED supply (mint supply net of the
  // vested LP burn stream), never the raw mint supply (SDK-MAIN-002).
  const supply = pricedLpSupplyOf(pool, options.nowSeconds);
  const actual = pool.tokens.map(t => bi(t.actualBalance));
  const surge = pool.tokens.map(t => tokenSurgeBucket(t, pool));
  const { transferAmounts: payouts } = exitTransferAmounts(actual, surge, bi(params.lpAmount), supply, pool.withdrawFeeBps ?? 0);
  // The burn stream keeps vesting until execution, so payouts only rise:
  // a slot paying 0 at `supply` can pay at the execution Clock. Add every
  // slot that pays at the fully vested (smallest) supply, with that payout,
  // so the hook / memo tail matches the ATAs `buildRemoveLiquidityTx` creates.
  const vestedSupply = fullyVestedLpSupplyOf(pool);
  if (vestedSupply !== null && vestedSupply > 0n) {
    try {
      exitTransferAmounts(actual, surge, bi(params.lpAmount), vestedSupply, pool.withdrawFeeBps ?? 0).transferAmounts
        .forEach((p, i) => { if (payouts[i] === 0n && p > 0n) payouts[i] = p; });
    } catch (e) {
      // The exit is priced (and refused or not) on `supply` above; a refusal at the vested bound adds nothing.
      if (!(e instanceof MathError)) throw e;
    }
  }
  const indices = payouts.flatMap((p, i) => (p > 0n ? [i] : []));
  if (!needsResolution(pool, indices)) return [];
  const legs: TransferLeg[] = indices.map((i) => {
    const t = pool.tokens[i];
    // Payout ATAs are created idempotently by the remove-liquidity transaction.
    return { mint: t.mint, tokenProgram: t.tokenProgram, source: t.vault, destination: deriveAta(params.user, t.mint, t.tokenProgram), authority: pool.address, amount: payouts[i], destinationCreatedInTx: true, destinationOwner: params.user };
  });
  return resolveTransferExtraAccounts(reader, legs, await mintSnapshots(reader, pool, indices, options), coreKeys(pool, params.user), options);
}

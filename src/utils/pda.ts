import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  LP_MINT_SEED,
  POOL_SEED,
  STLD_HELPER_SEED,
  TREASURY_SEED,
} from "../config";

export function derivePoolPda(
  programId: PublicKey,
  config: PublicKey,
  poolId: BN
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [POOL_SEED, config.toBuffer(), poolId.toArrayLike(Buffer, "le", 8)],
    programId
  );
}

export function deriveLpMint(
  cofferPoolProgramId: PublicKey,
  pool: PublicKey
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [LP_MINT_SEED, pool.toBuffer()],
    cofferPoolProgramId
  );
}

export function deriveHelperPda(
  stldProgramId: PublicKey,
  pool: PublicKey
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [STLD_HELPER_SEED, pool.toBuffer()],
    stldProgramId
  );
}

export function deriveTreasuryPda(
  protocolFeesProgramId: PublicKey
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([TREASURY_SEED], protocolFeesProgramId);
}

export function deriveAta(
  owner: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey
): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return ata;
}

/**
 * The token program of a pool snapshot's LP mint, for deriving LP ATAs.
 * `sync()` always sets `lpTokenProgram` (the mint's owner). A hand-built
 * snapshot must set it too: new v6.1 pools use Token-2022 while pools
 * upgraded in place keep classic SPL, so it cannot be guessed, and a silent
 * classic-SPL default derives the wrong user LP account (SDC-7). The one
 * explicit legacy case is `layoutVersion === 0` (a pre-v6.1 layout, whose LP
 * mint is always classic SPL); a snapshot that states neither is refused.
 */
export function poolLpTokenProgram(pool: { lpTokenProgram?: PublicKey; layoutVersion?: number }): PublicKey {
  if (pool.lpTokenProgram) return pool.lpTokenProgram;
  if (pool.layoutVersion === 0) return TOKEN_PROGRAM_ID;
  throw new Error("PoolInfo.lpTokenProgram is required (sync() sets it; a manual snapshot must pass the LP mint's owner, or layoutVersion: 0 for a pre-v6.1 pool)");
}

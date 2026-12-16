/**
 * Turns a composed zap into one unsigned v0 transaction and refuses it when it
 * breaks a limit. A zap is never split and never loses a guard to fit.
 */
import { AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { ATA_CREATE_TRACE, TRACE_BUDGET, v0AccountCount, v0WireSize } from "../atomicDeploy";
import { PACKET_BYTES } from "../plannedZap/walletAlt";
import { CompiledJupiterZap, JupiterZapBase, JupiterZapIn, JupiterZapOut, JupiterZapResult, zapErr, zapOk } from "./types";

/** Bytes left free by default: wallets add their own check instructions before signing. */
export const ZAP_WALLET_RESERVE_BYTES = 128;
/** Accounts one transaction can lock. */
export const MAX_ZAP_ACCOUNTS = 64;
const MAX_COMPUTE_UNITS = 1_400_000;
const U64_MAX = (1n << 64n) - 1n;

/**
 * Tables worth using, best first. A table costs 34 bytes and each address in
 * it saves 31, so one with a single match makes the transaction larger.
 */
export function selectLookupTables(payer: PublicKey, instructions: TransactionInstruction[], tables: AddressLookupTableAccount[]): AddressLookupTableAccount[] {
  // Signers and programs called directly cannot come from a table.
  const fixed = new Set([payer.toBase58(), ...instructions.flatMap((ix) => [ix.programId.toBase58(), ...ix.keys.filter((meta) => meta.isSigner).map((meta) => meta.pubkey.toBase58())])]);
  const open = new Set(instructions.flatMap((ix) => ix.keys.map((meta) => meta.pubkey.toBase58())).filter((address) => !fixed.has(address)));
  const rest = new Map(tables.map((table) => [table.key.toBase58(), { table, addresses: new Set(table.state.addresses.map((address) => address.toBase58())) }]));
  const selected: AddressLookupTableAccount[] = [];
  for (;;) {
    let best: { key: string; matches: string[] } | undefined;
    for (const [key, { addresses }] of rest) {
      const matches = [...open].filter((address) => addresses.has(address));
      if (matches.length > 1 && matches.length > (best?.matches.length ?? 0)) best = { key, matches };
    }
    if (!best) return selected;
    selected.push(rest.get(best.key)!.table);
    rest.delete(best.key);
    best.matches.forEach((address) => open.delete(address));
  }
}

/**
 * Instructions the zap runs at least, inner ones included; the runtime stops
 * at 64. Opening an account takes 5, each token transfer, mint and burn 1, a
 * Jupiter swap 1 and at least 3 per step. Every new account of a first-time
 * wallet counts, so a large pool can be out of reach although the bytes fit.
 */
export function zapInstructionCount(zap: JupiterZapIn | JupiterZapOut): number {
  const positive = (amounts: bigint[]): number => amounts.filter((amount) => amount > 0n).length;
  const jupiter = zap.swaps.reduce((count, { leg }) => count + 1 + 3 * Math.max(1, leg.hops.length), 0);
  // `swap_route_join_v1` makes two transfers per swap, then one per token and the mint; `add_liquidity` only the latter.
  const pool = zap.kind === "zap_in"
    ? (zap.route === "pool" ? 3 * positive(zap.depositAmounts) : positive(zap.depositAmounts) + 2)
    : positive(zap.withdrawMinimums) + 2 + 3 * (zap.instructions.length - 1 - zap.swaps.length);
  return zap.setup.length + zap.createdAccounts.length * (ATA_CREATE_TRACE - 1) + jupiter + pool + zap.cleanup.length;
}

/** Compute limit from a simulation: 1.2 times the measured units, 1.5 times when a step picks its venue on chain. */
export function zapComputeUnitLimit(zap: Pick<JupiterZapBase, "hasDynamicSwap">, unitsConsumed: number): number {
  if (!Number.isFinite(unitsConsumed) || unitsConsumed <= 0) return MAX_COMPUTE_UNITS;
  return Math.min(MAX_COMPUTE_UNITS, Math.ceil(unitsConsumed * (zap.hasDynamicSwap ? 1.5 : 1.2)));
}

export interface CompileJupiterZapParams {
  zap: JupiterZapIn | JupiterZapOut;
  blockhash: string;
  /** Default 1_400_000, for the simulation; then pass `zapComputeUnitLimit`. */
  computeUnitLimit?: number;
  computeUnitPriceMicroLamports?: number | bigint;
  /** Default `ZAP_WALLET_RESERVE_BYTES`. */
  walletReserve?: number;
}

/** Compile `zap`. `too_large` when it needs more than 1232 bytes with the reserve, more than 64 accounts or more instructions than the runtime runs. */
export function compileJupiterZap(params: CompileJupiterZapParams): JupiterZapResult<CompiledJupiterZap> {
  const { zap, blockhash, computeUnitLimit = MAX_COMPUTE_UNITS, walletReserve = ZAP_WALLET_RESERVE_BYTES } = params, price = BigInt(params.computeUnitPriceMicroLamports ?? 0);
  if (!Number.isInteger(computeUnitLimit) || computeUnitLimit < 1 || computeUnitLimit > MAX_COMPUTE_UNITS) return zapErr("invalid_input", `computeUnitLimit must be an integer in 1..${MAX_COMPUTE_UNITS}`);
  if (price < 0n || price > U64_MAX) return zapErr("invalid_input", "computeUnitPriceMicroLamports must fit u64");
  if (!Number.isInteger(walletReserve) || walletReserve < 0 || walletReserve >= PACKET_BYTES) return zapErr("invalid_input", "walletReserve must be an integer below 1232");

  const main = [...zap.setup, ...zap.instructions, ...zap.cleanup];
  if (main.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId))) return zapErr("invalid_input", "The zap already holds a compute budget instruction");
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
    ...(price > 0n ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price })] : []),
    ...(zap.heapFrameBytes === null ? [] : [ComputeBudgetProgram.requestHeapFrame({ bytes: zap.heapFrameBytes })]),
    ...main,
  ];
  const lookupTables = selectLookupTables(zap.user, instructions, zap.lookupTables);
  const message = new TransactionMessage({ payerKey: zap.user, recentBlockhash: blockhash, instructions }).compileToV0Message(lookupTables);
  if (message.header.numRequiredSignatures !== 1) return zapErr("build_rejected", "The zap would need another signature");

  const wireBytes = v0WireSize(message), accountLocks = v0AccountCount(message), steps = zapInstructionCount(zap);
  if (wireBytes + walletReserve > PACKET_BYTES) return zapErr("too_large", `This zap does not fit in one transaction (${wireBytes} of ${PACKET_BYTES - walletReserve} bytes)`);
  if (accountLocks > MAX_ZAP_ACCOUNTS) return zapErr("too_large", `This zap does not fit in one transaction (${accountLocks} of ${MAX_ZAP_ACCOUNTS} accounts)`);
  if (steps > TRACE_BUDGET) return zapErr("too_large", `This zap does not fit in one transaction (${steps} of ${TRACE_BUDGET} steps)`);
  return zapOk({ transaction: new VersionedTransaction(message), wireBytes, remainingBytes: PACKET_BYTES - wireBytes, accountLocks, computeUnitLimit, lookupTables });
}

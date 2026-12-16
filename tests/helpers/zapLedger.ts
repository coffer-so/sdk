/**
 * Executes the BYTES of a composed zap on a small ledger: token accounts,
 * native SOL, the pool and a Jupiter that may pay anything its own minimum
 * allows. It fails where the chain would fail, so a test can check what really
 * left the wallet instead of trusting the numbers of the quote.
 */
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { CofferPoolClient } from "../../src/clients/CofferPoolClient";
import { JUPITER_PROGRAM_ID, quoteExit, type JupiterZapIn, type JupiterZapOut } from "../../src/clients/jupiterZap";
import { simulatePoolSwap, swapLegOf } from "../../src/clients/quote-math";
import { pricedLpSupplyOf } from "../../src/math/lpTransferFee";
import { replay } from "../../src/math/planner";
import type { PoolInfo } from "../../src/types/pool";
import { bn, cfg } from "./poolFixture";

const LIGHTHOUSE = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
const RENT = 2_039_280n;
const DISC = { add: "b59d59438fb63448", remove: "5055d14818ceb16c", swap: "f8c69e91e17587c8", route: "c81d70ad5bfad0c2" };

/** Output of a Jupiter swap, given its minimum and its quote. */
export type Payout = (minimum: bigint, quoted: bigint) => bigint;

export class ZapLedger {
  readonly tokens = new Map<string, bigint>();
  lamports: bigint;
  /** Lamports at the wSOL account that are not counted as tokens yet. */
  private unsynced = 0n;
  readonly log: string[] = [];

  constructor(private readonly user: PublicKey, private pool: PoolInfo, private readonly payout: Payout, lamports = 10_000_000_000n) { this.lamports = lamports; }
  set(account: PublicKey, amount: bigint): this { this.tokens.set(account.toBase58(), amount); return this; }
  balance(account: PublicKey): bigint { return this.tokens.get(account.toBase58()) ?? 0n; }

  private move(account: PublicKey, change: bigint): void {
    const id = account.toBase58(), before = this.tokens.get(id);
    if (before === undefined) throw new Error(`no account ${id}`);
    if (before + change < 0n) throw new Error(`insufficient funds in ${id}: ${before} ${change}`);
    this.tokens.set(id, before + change);
  }

  run(zap: JupiterZapIn | JupiterZapOut): this {
    for (const ix of [...zap.setup, ...zap.instructions, ...zap.cleanup]) this.execute(ix);
    return this;
  }

  private execute(ix: TransactionInstruction): void {
    const program = ix.programId.toBase58(), { data, keys } = ix, at = (i: number): PublicKey => keys[i].pubkey;
    if (keys.some((k) => k.isSigner && !k.pubkey.equals(this.user))) throw new Error("foreign signer");
    if (program === SystemProgram.programId.toBase58()) {
      const lamports = data.readBigUInt64LE(4);
      this.lamports -= lamports; this.unsynced += lamports; this.log.push("wrap");
      if (this.lamports < 0n) throw new Error("insufficient lamports");
    } else if (program === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()) {
      const id = at(1).toBase58(), isIdempotent = data[0] === 1;
      if (this.tokens.has(id)) { if (!isIdempotent) throw new Error("account already exists"); return; }
      this.tokens.set(id, 0n); this.lamports -= RENT; this.log.push("open");
    } else if ([TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].some((p) => p.toBase58() === program)) {
      if (data[0] === 17) { this.move(at(0), this.unsynced); this.unsynced = 0n; this.log.push("sync"); }
      else if (data[0] === 9) { this.lamports += this.balance(at(0)) + RENT; this.tokens.delete(at(0).toBase58()); this.log.push("close"); }
      else throw new Error("unexpected token instruction");
    } else if (program === JUPITER_PROGRAM_ID.toBase58()) {
      const amount = data.readBigUInt64LE(8), quoted = data.readBigUInt64LE(16), minimum = (quoted * BigInt(10_000 - data.readUInt16LE(24))) / 10_000n, paid = this.payout(minimum, quoted);
      if (paid < minimum) throw new Error("SlippageToleranceExceeded");
      this.move(at(1), -amount); this.move(at(2), paid); this.log.push("jupiter");
    } else if (program === LIGHTHOUSE) {
      if (data[0] !== 9 || data[2] !== 2 || data[11] !== 4) throw new Error("unexpected assertion");
      if (this.balance(at(0)) < data.readBigUInt64LE(3)) throw new Error("AssertionFailed");
      this.log.push("guard");
    } else if (program === cfg.programs.cofferPool.toBase58()) this.executePool(ix);
    else throw new Error(`unexpected program ${program}`);
  }

  private executePool({ data, keys }: TransactionInstruction): void {
    const disc = data.subarray(0, 8).toString("hex"), n = this.pool.tokenCount, lp = keys[2].pubkey;
    const vec = (offset: number): bigint[] => Array.from({ length: data.readUInt32LE(offset) }, (_, i) => data.readBigUInt64LE(offset + 4 + i * 8));
    const now = BigInt(this.pool.chainTimestamp!);
    if (disc === DISC.add) {
      const ceilings = vec(8), minimum = data.readBigUInt64LE(8 + 4 + n * 8);
      const quote = CofferPoolClient.fromSnapshot(cfg, this.pool).quoteAddLiquidity(ceilings.map(bn), 999_999);
      if (!quote.ok) throw new Error(quote.error.humanMessage);
      if (BigInt(quote.data.lpOut.toString()) < minimum) throw new Error("InsufficientLpOut");
      quote.data.chargedAmounts.forEach((amount, i) => { if (!amount.isZero()) this.move(keys[5 + i * 2].pubkey, -BigInt(amount.toString())); });
      this.move(lp, BigInt(quote.data.lpOut.toString())); this.log.push("add");
    } else if (disc === DISC.remove) {
      const amount = data.readBigUInt64LE(8), minimums = vec(16), exit = quoteExit({ config: cfg, pool: this.pool, lpAmount: amount });
      if (!exit.ok) throw new Error(exit.error.humanMessage);
      exit.data.received.forEach((received, i) => {
        if (received < minimums[i]) throw new Error("InsufficientTokensOut");
        if (received > 0n) this.move(keys[5 + i * 2 + 1].pubkey, received);
      });
      this.move(lp, -exit.data.burnedLp); this.pool = exit.data.after; this.log.push("remove");
    } else if (disc === DISC.swap) {
      const amount = data.readBigUInt64LE(8), minimum = data.readBigUInt64LE(16), result = simulatePoolSwap(this.pool, data[24], data[25], amount, now, true);
      if (result.amountOutReceived < minimum) throw new Error("SlippageExceeded");
      this.move(keys[3].pubkey, -amount); this.move(keys[4].pubkey, result.amountOutReceived); this.log.push("swap");
    } else if (disc === DISC.route) {
      const input = data[8], allocations = vec(9), minimum = data.readBigUInt64LE(9 + 4 + n * 8), { pool } = this;
      const result = replay({ tokens: pool.tokens.map((t) => swapLegOf(t, pool)), lpSupply: pricedLpSupplyOf(pool), swapFeeRate: pool.swapFeeRate, protocolFeeRate: pool.protocolFeeRate, creatorFeeBps: pool.creatorFeeBps, depositFeeBps: pool.depositFeeBps, now }, input, allocations.reduce((a, b) => a + b, 0n), allocations);
      if (result.lp < minimum) throw new Error("InsufficientLpOut");
      for (const leg of result.swaps) { this.move(keys[5 + input * 2].pubkey, -leg.grossInput); this.move(keys[5 + leg.output * 2].pubkey, leg.netOutput); }
      result.depositedGross.forEach((amount, i) => { if (amount > 0n) this.move(keys[5 + i * 2].pubkey, -amount); });
      this.move(lp, result.lp); this.log.push("route");
    } else throw new Error(`unexpected pool instruction ${disc}`);
  }
}

/** Deterministic numbers for the property tests. */
export function random(seed: number): { next(): number; int(min: number, max: number): number; big(min: bigint, max: bigint): bigint } {
  let state = seed >>> 0;
  const next = (): number => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: (min, max) => min + Math.floor(next() * (max - min + 1)), big: (min, max) => min + BigInt(Math.floor(next() * 1e9)) * (max - min) / 1_000_000_000n };
}
export const isNativeMint = (mint: PublicKey): boolean => mint.equals(NATIVE_MINT);

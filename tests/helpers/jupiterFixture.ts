/** Fakes for the Jupiter zap suites: `/build` replies, and a chain that answers `getMultipleAccountsInfo`. */
import { AccountInfo, AddressLookupTableProgram, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { PoolInfo } from "../../src/types/pool";
import { deriveAta } from "../../src/utils/pda";
import { JUPITER_PROGRAM_ID, type JupiterBuildRequest } from "../../src/clients/jupiterZap";

export const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const EVENT_AUTHORITY = new PublicKey("D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf");
export const key = (): PublicKey => Keypair.generate().publicKey;
export const U64_MAX = (1n << 64n) - 1n;

export interface FakeBuildOptions {
  /** Expected output. */
  out: bigint;
  inputProgram?: PublicKey;
  outputProgram?: PublicKey;
  /** Accounts of the venues behind the route. */
  venueAccounts?: PublicKey[];
  tables?: PublicKey[];
  /** Accounts of the taker for tokens in between. */
  viaMints?: PublicKey[];
  unitPrice?: bigint;
}

/** A `route_v2` reply like the recorded ones. */
export function fakeBuild(request: JupiterBuildRequest, o: FakeBuildOptions): any {
  const { inputMint, outputMint, taker, amount, slippageBps } = request, inputProgram = o.inputProgram ?? TOKEN_PROGRAM_ID, outputProgram = o.outputProgram ?? TOKEN_PROGRAM_ID;
  const source = deriveAta(taker, inputMint, inputProgram), destination = deriveAta(taker, outputMint, outputProgram);
  const account = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey: pubkey.toBase58(), isSigner, isWritable });
  const data = Buffer.alloc(8 + 8 + 8 + 2 + 2 + 2 + 4 + 5);
  Buffer.from("bb64facc31c4af14", "hex").copy(data);
  data.writeBigUInt64LE(amount, 8); data.writeBigUInt64LE(o.out, 16); data.writeUInt16LE(slippageBps, 24); data.writeUInt32LE(1, 30);
  const setup = [[inputMint, inputProgram], ...(o.viaMints ?? []).map((mint) => [mint, TOKEN_PROGRAM_ID]), [outputMint, outputProgram]].map(([mint, program]) => {
    const ix = createAssociatedTokenAccountIdempotentInstruction(taker, deriveAta(taker, mint, program), taker, mint, program);
    return { programId: ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), accounts: ix.keys.map((k) => account(k.pubkey, k.isWritable, k.isSigner)), data: ix.data.toString("base64") };
  });
  const price = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: o.unitPrice ?? 4831n });
  return {
    inputMint: inputMint.toBase58(), outputMint: outputMint.toBase58(), inAmount: amount.toString(), outAmount: o.out.toString(),
    // Jupiter rounds its threshold up.
    otherAmountThreshold: ((o.out * BigInt(10_000 - slippageBps) + 9_999n) / 10_000n).toString(),
    swapMode: "ExactIn", slippageBps, priceImpactPct: "0.0001",
    routePlan: [{ percent: 100, bps: 10_000, swapInfo: { ammKey: key().toBase58(), label: "Whirlpool", inputMint: inputMint.toBase58(), outputMint: outputMint.toBase58(), inAmount: amount.toString(), outAmount: o.out.toString() } }],
    computeBudgetInstructions: [{ programId: price.programId.toBase58(), accounts: [], data: price.data.toString("base64") }],
    setupInstructions: setup,
    swapInstruction: {
      programId: JUPITER_PROGRAM_ID.toBase58(),
      accounts: [
        account(taker, false, true), account(source, true), account(destination, true), account(inputMint), account(outputMint), account(inputProgram), account(outputProgram),
        account(JUPITER_PROGRAM_ID), account(EVENT_AUTHORITY), account(JUPITER_PROGRAM_ID),
        ...(o.viaMints ?? []).map((mint) => account(deriveAta(taker, mint, TOKEN_PROGRAM_ID), true)), ...(o.venueAccounts ?? []).map((k) => account(k, true)),
      ],
      data: data.toString("base64"),
    },
    cleanupInstruction: null, otherInstructions: [], tipInstruction: null,
    addressesByLookupTableAddress: Object.fromEntries((o.tables ?? []).map((t) => [t.toBase58(), []])),
    blockhashWithMetadata: { blockhash: Array(32).fill(7), lastValidBlockHeight: 1 }, transactionVersion: 0,
  };
}

type Info = AccountInfo<Buffer>;
const info = (owner: PublicKey, data: Buffer, lamports = 2_039_280): Info => ({ owner, data, lamports, executable: false, rentEpoch: 0 });

/** Initialized mint; `extensions` are raw TLV bodies by type, Token-2022 only. */
export function mintAccount(program: PublicKey, decimals: number, extensions: Array<[type: number, body: Buffer]> = []): Info {
  const base = Buffer.alloc(82); base.writeBigUInt64LE(10n ** 15n, 36); base[44] = decimals; base[45] = 1;
  if (!extensions.length) return info(program, base);
  const tlv = extensions.map(([type, body]) => { const head = Buffer.alloc(4); head.writeUInt16LE(type, 0); head.writeUInt16LE(body.length, 2); return Buffer.concat([head, body]); });
  return info(program, Buffer.concat([base, Buffer.alloc(83), Buffer.from([1]), ...tlv]));
}

export interface TokenAccountOptions { state?: number; closeAuthority?: PublicKey; holder?: PublicKey; wantsMemo?: boolean }
export function tokenAccount(program: PublicKey, mint: PublicKey, owner: PublicKey, amount: bigint, o: TokenAccountOptions = {}): Info {
  const data = Buffer.alloc(165);
  mint.toBuffer().copy(data, 0); (o.holder ?? owner).toBuffer().copy(data, 32); data.writeBigUInt64LE(amount, 64); data[108] = o.state ?? 1;
  if (mint.equals(NATIVE_MINT)) { data.writeUInt32LE(1, 109); data.writeBigUInt64LE(2_039_280n, 113); }
  if (o.closeAuthority) { data.writeUInt32LE(1, 129); o.closeAuthority.toBuffer().copy(data, 133); }
  // Account type, then MemoTransfer (8) with its one byte.
  return info(program, o.wantsMemo ? Buffer.concat([data, Buffer.from([2, 8, 0, 1, 0, 1])]) : data);
}

export function lookupTable(addresses: PublicKey[], deactivationSlot = U64_MAX): Info {
  const head = Buffer.alloc(56); head.writeUInt32LE(1, 0); head.writeBigUInt64LE(deactivationSlot, 4);
  return info(AddressLookupTableProgram.programId, Buffer.concat([head, ...addresses.map((a) => a.toBuffer())]));
}

/** Accounts by address, with the two reads the SDK uses. */
export class FakeChain {
  readonly accounts = new Map<string, Info>();
  reads = 0;
  set(address: PublicKey, account: Info | null): this { if (account) this.accounts.set(address.toBase58(), account); else this.accounts.delete(address.toBase58()); return this; }
  async getAccountInfo(address: PublicKey): Promise<Info | null> { return this.accounts.get(address.toBase58()) ?? null; }
  async getMultipleAccountsInfo(addresses: PublicKey[]): Promise<Array<Info | null>> { this.reads++; return addresses.map((a) => this.accounts.get(a.toBase58()) ?? null); }
  async getSlot(): Promise<number> { return 1; }

  /** Mints of the pool, its LP mint, its lookup table and the wallet's SOL. */
  static forPool(pool: PoolInfo, user: PublicKey, lamports = 10_000_000_000): FakeChain {
    const chain = new FakeChain().mint(NATIVE_MINT, 9);
    for (const t of pool.tokens) chain.set(t.mint, mintAccount(t.tokenProgram, t.decimals));
    chain.set(pool.lpMint, mintAccount(pool.lpTokenProgram ?? TOKEN_2022_PROGRAM_ID, 9));
    chain.set(user, info(SystemProgram.programId, Buffer.alloc(0), lamports));
    if (!pool.lookupTable.equals(PublicKey.default)) chain.set(pool.lookupTable, lookupTable(poolTableAddresses(pool)));
    return chain;
  }
  mint(mint: PublicKey, decimals = 6, program = TOKEN_PROGRAM_ID, extensions: Array<[number, Buffer]> = []): this { return this.set(mint, mintAccount(program, decimals, extensions)); }
  /** Give `owner` a token account with a balance. */
  hold(owner: PublicKey, mint: PublicKey, amount: bigint, program = TOKEN_PROGRAM_ID, o: TokenAccountOptions = {}): this { return this.set(deriveAta(owner, mint, program), tokenAccount(program, mint, owner, amount, o)); }
}

/** What `initialize_pool_alt` writes. */
export const poolTableAddresses = (pool: PoolInfo): PublicKey[] =>
  [pool.address, pool.lpMint, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, SystemProgram.programId, ...pool.tokens.flatMap((t) => [t.vault, t.mint])];

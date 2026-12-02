/**
 * T8 atomic deploy (`buildAtomicDeploy`) against a fake connection: layouts
 * by token count, paused launch, Jito marker, hooked deploy, identity
 * verification, and the refusals.
 */
import { AddressLookupTableProgram, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, VersionedTransaction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import {
  buildAtomicDeploy, DeployBuildConnection, SOLANA_TX_LIMIT, TRACE_BUDGET, INIT_POOL_TRACE, ATA_CREATE_TRACE, seedTrace, JITO_DONT_FRONT,
  POOL_CONFIG_LEN, POOL_CONFIG_DISCRIMINATOR, v0WireSize, v0AccountCount, randomPoolId, assertDontFrontReadOnly, bundleTransactions, deployHookAccounts,
  SEED_LOG_BUDGET, PREFUNDED_ACCOUNT_LOG_BYTES, estimateDeployLogBytes, sendAtomicDeploy,
} from "../src/clients/atomicDeploy";
import rwaProfiles from "./fixtures/rwa/MINT-PROFILES.json";
import rwaMints from "./fixtures/rwa/RPC-final-selection-base64.json";
import { validatePoolIdentity, verifyCreatedPool, POOL_ACCOUNT_DISCRIMINATOR, randomPoolIdU64 } from "../src/clients/poolIdentity";
import { POOL_LAYOUT, TOKEN_SLOT_LAYOUT, POOL_LEN_V61, POOL_LEN_V5 } from "../src/parsers/layout";
import { LP_METADATA_GOOD, LP_METADATA_MAX } from "../src/utils/lpMetadata";
import { hookCallerPda } from "../src/utils/hooks";
import { HOOK_FLAGS, DEFAULT_INITIAL_LP_SUPPLY, MIN_INITIAL_LP_SUPPLY } from "../src/config";
import { derivePoolPda, deriveLpMint, deriveAta } from "../src/utils/pda";
import { cfg } from "./helpers/poolFixture";
import type { ExpectedPoolIdentity } from "../src/types/tx-v61";

const pk = (): PublicKey => Keypair.generate().publicKey;
const BLOCKHASH = "11111111111111111111111111111111";

interface FakeOpts { mintOwners?: Map<string, PublicKey>; occupied?: Map<string, { owner: PublicKey; data: Buffer; executable?: boolean }>; config?: { owner: PublicKey; data: Buffer } | null }
function fakeConnection(configKey: PublicKey, o: FakeOpts = {}): DeployBuildConnection & { calls: string[] } {
  const configInfo = o.config === undefined ? { owner: cfg.programs.cofferPool, data: Buffer.concat([POOL_CONFIG_DISCRIMINATOR, Buffer.alloc(POOL_CONFIG_LEN - 8)]) } : o.config;
  const calls: string[] = [];
  return {
    calls,
    async getMultipleAccountsInfo(keys) {
      calls.push("getMultipleAccountsInfo");
      return keys.map((k) => {
        const s = k.toBase58();
        if (k.equals(SYSVAR_CLOCK_PUBKEY)) return { owner: new PublicKey("Sysvar1111111111111111111111111111111111111"), data: Buffer.alloc(40), executable: false, lamports: 1 };
        if (k.equals(configKey)) return configInfo ? { ...configInfo, executable: false, lamports: 1 } : null;
        if (o.occupied?.has(s)) return { ...o.occupied.get(s)!, executable: o.occupied.get(s)!.executable ?? false, lamports: 1 };
        if (o.mintOwners?.has(s)) return { owner: o.mintOwners.get(s)!, data: (() => { const b = Buffer.alloc(82); b[45] = 1; return b; })(), executable: false, lamports: 1 };
        return null;
      });
    },
    async getLatestBlockhash() { calls.push("getLatestBlockhash"); return { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000 }; },
    async getBlockHeight() { calls.push("getBlockHeight"); return 900; },
    async getSlot() { calls.push("getSlot"); return 123_456; },
  };
}
function params(n: number, extra: Record<string, unknown> = {}) {
  const mints = Array.from({ length: n }, pk);
  const w = Math.floor(10_000 / n);
  return {
    seedEpoch: 0n, seedMintSnapshots: mints.map(address => { const data = Buffer.alloc(82); data[45] = 1; return { address, owner: TOKEN_PROGRAM_ID, data }; }),
    payer: pk(), config: pk(), mints, tokenPrograms: Array(n).fill(TOKEN_PROGRAM_ID),
    weights: Array.from({ length: n }, (_, i) => new BN(i === n - 1 ? 10_000 - w * (n - 1) : w)),
    virtualBalances: Array(n).fill(new BN(1_000_000)), swapFeeRate: 3000, seedAmounts: Array(n).fill(new BN(1_000)), lpMetadata: LP_METADATA_GOOD, poolId: new BN(7), ...extra,
  } as any;
}
const progs = (tx: VersionedTransaction) => tx.message.compiledInstructions.map((ci) => tx.message.staticAccountKeys[ci.programIdIndex].toBase58());
const INIT_DISC = "5fb40aac54aee828", SEED_DISC = "b4395e2349300d0b", SET_SWAPS_DISC = "909acd3af1a94028";
const discs = (ixs: { data: Buffer }[]) => ixs.map((ix) => ix.data.subarray(0, 8).toString("hex"));
const atasIn = (ixs: { programId: PublicKey }[]) => ixs.filter((ix) => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).length;

describe("layouts", () => {
  test("[P01] n=2: single transaction, init + 3 ATAs + seed, CU ix first, no ALT", async () => {
    const p = params(2); const conn = fakeConnection(p.config);
    const r = await buildAtomicDeploy(cfg, conn, p);
    expect(r.layout).toBe("single"); expect(r.transactions.length).toBe(1); expect(r.seedTxIndex).toBe(1); expect(r.poolTxCount).toBe(1); expect(r.altAddress).toBeNull();
    const ixs = r.instructions[0];
    expect(ixs[0].programId.equals(ComputeBudgetProgram.programId)).toBe(true);
    expect(discs(ixs.slice(1, 2))).toEqual([INIT_DISC]);
    expect(ixs.slice(2, 5).every((ix) => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID))).toBe(true);
    expect(discs(ixs.slice(5))).toEqual([SEED_DISC]);
    expect(r.txSizes[0]).toBe(v0WireSize(r.transactions[0].message as any)); expect(r.txSizes[0]).toBeLessThanOrEqual(SOLANA_TX_LIMIT);
    expect(r.traces[0]).toBe(INIT_POOL_TRACE + ATA_CREATE_TRACE * 3 + seedTrace(2) + 1); expect(r.traces[0]).toBeLessThanOrEqual(TRACE_BUDGET);
    expect(r.blockhash).toBe(BLOCKHASH); expect(r.lastValidBlockHeight).toBe(1_000);
    expect(r.poolPda.equals(derivePoolPda(cfg.programs.cofferPool, p.config, p.poolId)[0])).toBe(true);
    expect(r.lpMint.equals(deriveLpMint(cfg.programs.cofferPool, r.poolPda)[0])).toBe(true);
    expect(r.vaults.map(String)).toEqual(p.mints.map((m: PublicKey) => deriveAta(r.poolPda, m, TOKEN_PROGRAM_ID).toBase58()));
    expect(r.userLpAccount.equals(deriveAta(p.payer, r.lpMint, TOKEN_2022_PROGRAM_ID))).toBe(true);
    expect(r.swapsEnabledAtLaunch).toBe(true); expect(r.computeBudgetInTx2).toBe(true);
    expect(conn.calls).not.toContain("getSlot");
  });
  test("[P02] n=6: ALT + spilled vault ATAs in tx1, init + the rest + seed in tx2 (alt-1)", async () => {
    // n=5 now fits `split` without a table ([L02b]); n=6 needs the ALT, and the log budget spills 5 of
    // the 6 vault ATAs next to it (8,884 B estimated; with all 7 ATAs next to the seed: 15,755 B).
    const p = params(6); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    expect(r.layout).toBe("alt-1"); expect(r.transactions.length).toBe(2); expect(r.seedTxIndex).toBe(2); expect(r.poolTxCount).toBe(1);
    expect(r.altAddress).not.toBeNull(); expect(r.altAddresses.length).toBeGreaterThan(0);
    expect(r.instructions[0][0].programId.equals(AddressLookupTableProgram.programId)).toBe(true);
    expect(discs(r.instructions[1]).filter((d) => d === INIT_DISC || d === SEED_DISC)).toEqual([INIT_DISC, SEED_DISC]);
    expect(r.txSizes.every((s) => s <= SOLANA_TX_LIMIT)).toBe(true); expect(r.traces.every((t) => t <= TRACE_BUDGET)).toBe(true);
    expect(r.transactions[1].message.addressTableLookups.length).toBe(1);
    expect(r.transactions[1].message.addressTableLookups[0].accountKey.equals(r.altAddress!)).toBe(true);
    expect(r.vaultAtasInTx1).toBe(5);
    expect(atasIn(r.instructions[0])).toBe(5); expect(atasIn(r.instructions[1])).toBe(2);
    expect(r.estimatedSeedTxLogBytes).toBeLessThanOrEqual(SEED_LOG_BUDGET); expect(r.seedLogBudgetExceeded).toBe(false);
    expect(bundleTransactions(r).length).toBe(1);
  });
  test("[P03] n=10: the ALT packet is full (1232 B), so init gets its own packet (alt-2) and the seed is last", async () => {
    const p = params(10); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    expect(r.layout).toBe("alt-2"); expect(r.transactions.length).toBe(3); expect(r.seedTxIndex).toBe(3); expect(r.poolTxCount).toBe(2);
    expect(r.txSizes[0]).toBe(SOLANA_TX_LIMIT); expect(r.altAddresses.length).toBe(30);
    expect(discs(r.instructions[1])).toContain(INIT_DISC); expect(discs(r.instructions[1])).not.toContain(SEED_DISC);
    expect(discs(r.instructions[2])).toContain(SEED_DISC); expect(discs(r.instructions[2])).not.toContain(INIT_DISC);
    expect(r.txSizes.every((s) => s <= SOLANA_TX_LIMIT)).toBe(true); expect(r.traces.every((t) => t <= TRACE_BUDGET)).toBe(true);
    // The log budget moves 8 vault ATAs next to init: tx3 = 2 vault ATAs + LP ATA + seed is 8,379 B
    // estimated (the old 10 ATAs + seed: 17,708 B, the seed event cut). Both pool transactions
    // keep an explicit CU limit.
    expect(r.vaultAtasInTx1).toBe(8); expect(r.computeBudgetInTx2).toBe(true);
    expect(r.traces).toEqual([2, INIT_POOL_TRACE + ATA_CREATE_TRACE * 8 + 1, ATA_CREATE_TRACE * 3 + seedTrace(10) + 1]);
    expect(r.instructions[2].filter((ix) => ix.programId.equals(ComputeBudgetProgram.programId)).length).toBe(1);
    expect(atasIn(r.instructions[1])).toBe(8);
    expect(atasIn(r.instructions[2])).toBe(3);
    expect(r.estimatedSeedTxLogBytes).toBe(8379); expect(r.seedLogBudgetExceeded).toBe(false);
    expect(r.accountCount).toBeGreaterThan(30);
    // the bundle = the pool-state transactions (the ALT packet lands first, on its own)
    expect(bundleTransactions(r).length).toBe(2);
  });
  test("[P04] every layout shares one blockhash and the seed carries the creator-chosen LP supply", async () => {
    for (const n of [2, 5, 10]) {
      const p = params(n, { initialLpSupply: new BN(MIN_INITIAL_LP_SUPPLY.toString()) });
      const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
      expect(r.transactions.every((tx) => tx.message.recentBlockhash === BLOCKHASH)).toBe(true);
      const seed = r.instructions[r.seedTxIndex - 1].find((ix) => ix.data.subarray(0, 8).toString("hex") === SEED_DISC)!;
      expect(seed.data.readBigUInt64LE(8 + 4 + 8 * n)).toBe(MIN_INITIAL_LP_SUPPLY);
    }
    const p2 = params(2);
    const d = await buildAtomicDeploy(cfg, fakeConnection(p2.config), p2);
    const seed = d.instructions[0].find((ix) => ix.data.subarray(0, 8).toString("hex") === SEED_DISC)!;
    expect(seed.data.readBigUInt64LE(8 + 4 + 16)).toBe(DEFAULT_INITIAL_LP_SUPPLY);
  });
  test("[P05] layout: \"alt\" forces a table even for n=2; \"single\" refuses n=10; allowSplit false refuses n=10", async () => {
    const p2 = params(2, { layout: "alt" });
    expect((await buildAtomicDeploy(cfg, fakeConnection(p2.config), p2)).layout).toBe("alt-1");
    const p10 = params(10, { layout: "single" });
    await expect(buildAtomicDeploy(cfg, fakeConnection(p10.config), p10)).rejects.toThrow(/no deploy layout fits/);
    const p10b = params(10, { allowSplit: false });
    await expect(buildAtomicDeploy(cfg, fakeConnection(p10b.config), p10b)).rejects.toThrow(/no deploy layout fits/);
  });
  test("[P06] an explicit blockhash / recentSlot skips the RPC; a priority fee adds the price ix", async () => {
    const p = params(5, { blockhash: BLOCKHASH, recentSlot: 5, computeUnitPrice: 1_000 }); const conn = fakeConnection(p.config);
    const r = await buildAtomicDeploy(cfg, conn, p);
    expect(conn.calls).not.toContain("getLatestBlockhash"); expect(conn.calls).not.toContain("getSlot"); expect(conn.calls).toContain("getBlockHeight");
    expect(r.lastValidBlockHeight).toBe(900 + 150);
    expect(r.instructions[1].filter((ix) => ix.programId.equals(ComputeBudgetProgram.programId)).length).toBe(2);
  });
  test("[P07] token programs are read from the mint owners when omitted", async () => {
    const p = params(2); delete p.tokenPrograms; delete p.seedMintSnapshots; delete p.seedEpoch;
    const owners = new Map<string, PublicKey>([[p.mints[0].toBase58(), TOKEN_PROGRAM_ID], [p.mints[1].toBase58(), TOKEN_2022_PROGRAM_ID]]);
    const r = await buildAtomicDeploy(cfg, fakeConnection(p.config, { mintOwners: owners }), p);
    expect(r.tokenPrograms.map(String)).toEqual([TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()]);
    expect(r.expectedIdentity.tokenPrograms[1].equals(TOKEN_2022_PROGRAM_ID)).toBe(true);
  });
});

describe("paused launch, Jito marker, hooks", () => {
  test("[P08] swapsEnabledAtLaunch false: set_swaps_enabled(false) rides in the seed transaction, identity records it", async () => {
    for (const n of [2, 5, 10]) {
      const p = params(n, { swapsEnabledAtLaunch: false }); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
      const seedIxs = r.instructions[r.seedTxIndex - 1];
      const d = discs(seedIxs);
      expect(d[d.length - 1]).toBe(SET_SWAPS_DISC); expect(d[d.length - 2]).toBe(SEED_DISC);
      expect(seedIxs[seedIxs.length - 1].data[8]).toBe(0);
      expect(r.expectedIdentity.swapsEnabled).toBe(false); expect(r.swapsEnabledAtLaunch).toBe(false);
    }
  });
  test("[P09] jitoDontFront: the marker is a read-only key of the seed tx's ComputeBudget ix and the assertion passes", async () => {
    for (const n of [2, 5, 10]) {
      const p = params(n, { jitoDontFront: true }); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
      const seedTx = r.transactions[r.seedTxIndex - 1];
      const idx = seedTx.message.staticAccountKeys.findIndex((k) => k.equals(JITO_DONT_FRONT));
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(seedTx.message.isAccountWritable(idx)).toBe(false); expect(seedTx.message.isAccountSigner(idx)).toBe(false);
      expect(() => assertDontFrontReadOnly(seedTx)).not.toThrow();
      expect(r.computeBudgetInTx2).toBe(true);
      // The marker never leaks into the earlier (ALT) transactions.
      for (const tx of r.transactions.slice(0, -1)) expect(tx.message.staticAccountKeys.some((k) => k.equals(JITO_DONT_FRONT))).toBe(false);
    }
  });
  test("[P10] a hooked deploy: Option<HookConfig>=Some in init, the slice after the mints and after the seed's ×4 block", async () => {
    const hookProgram = pk();
    const hookConfig = { program: hookProgram, flags: HOOK_FLAGS.BEFORE_SWAP | HOOK_FLAGS.BEFORE_ADD_LIQUIDITY, feeMin: 0, feeMax: 0, maxCu: 20_000, accountsLen: 2 };
    const hookAccounts = deployHookAccounts({ hookConfig, hookAccounts: [{ pubkey: hookProgram, isSigner: false, isWritable: false }, { pubkey: hookCallerPda(hookProgram, cfg.programs.cofferPool)[0], isSigner: false, isWritable: false }] });
    expect(hookAccounts.length).toBe(2);
    const p = params(2, { hookConfig, hookAccounts, externalCpiTraceBudget: 2 }); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config, { occupied: new Map([[hookProgram.toBase58(), { owner: SystemProgram.programId, data: Buffer.alloc(0), executable: true }]]) }), p);
    const init = r.instructions[0].find((ix) => ix.data.subarray(0, 8).toString("hex") === INIT_DISC)!;
    expect(init.data[init.data.length - 50]).toBe(1); expect(init.data.readUInt16LE(init.data.length - 2)).toBe(0);
    expect(init.keys.slice(-2).map((k) => k.pubkey.toBase58())).toEqual(hookAccounts.map((a) => a.pubkey.toBase58()));
    const seed = r.instructions[0].find((ix) => ix.data.subarray(0, 8).toString("hex") === SEED_DISC)!;
    expect(seed.keys.slice(-2).map((k) => k.pubkey.toBase58())).toEqual(hookAccounts.map((a) => a.pubkey.toBase58()));
    expect(r.altAddresses.length).toBe(0);
    expect(deployHookAccounts({})).toEqual([]);
  });
  test("[P11] fee parameters reach initialize_pool", async () => {
    const p = params(2, { creatorFeeBps: 2500, depositFeeBps: 5, withdrawFeeBps: 7 }); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    const init = r.instructions[0].find((ix) => ix.data.subarray(0, 8).toString("hex") === INIT_DISC)!;
    const o = init.data.length - 9;
    expect([init.data.readUInt16LE(o), init.data.readUInt16LE(o + 2), init.data.readUInt16LE(o + 4), init.data[o + 6], init.data.readUInt16LE(o + 7)]).toEqual([2500, 5, 7, 0, 0]);
  });
});

describe("refusals", () => {
  test("[N01] token count, array lengths, weights sum, zero vb, all-zero seed", async () => {
    const conn = (p: any) => fakeConnection(p.config);
    const one = params(1); await expect(buildAtomicDeploy(cfg, conn(one), one)).rejects.toThrow(/outside \[2, 10\]/);
    const eleven = params(11); await expect(buildAtomicDeploy(cfg, conn(eleven), eleven)).rejects.toThrow(/outside \[2, 10\]/);
    const badLen = params(2, { weights: [new BN(10_000)] }); await expect(buildAtomicDeploy(cfg, conn(badLen), badLen)).rejects.toThrow(/match mints length/);
    const badSum = params(2, { weights: [new BN(5000), new BN(4000)] }); await expect(buildAtomicDeploy(cfg, conn(badSum), badSum)).rejects.toThrow(/sum to 10000/);
    const zeroVb = params(2, { virtualBalances: [new BN(0), new BN(1)] }); await expect(buildAtomicDeploy(cfg, conn(zeroVb), zeroVb)).rejects.toThrow(/> 0/);
    const zeroSeed = params(2, { seedAmounts: [new BN(0), new BN(0)] }); await expect(buildAtomicDeploy(cfg, conn(zeroSeed), zeroSeed)).rejects.toThrow(/non-zero/);
  });
  test("[N02] LP program, LP metadata, hook config / slice, supply bounds", async () => {
    const conn = (p: any) => fakeConnection(p.config);
    const spl = params(2, { lpTokenProgram: TOKEN_PROGRAM_ID }); await expect(buildAtomicDeploy(cfg, conn(spl), spl)).rejects.toThrow(/Token-2022/);
    const meta = params(2, { lpMetadata: { name: "", symbol: "x", uri: "https://x" } }); await expect(buildAtomicDeploy(cfg, conn(meta), meta)).rejects.toThrow(/LpNameInvalid/);
    const hook = params(2, { hookConfig: { program: pk(), flags: 0, feeMin: 0, feeMax: 0, maxCu: 20_000, accountsLen: 2 } }); await expect(buildAtomicDeploy(cfg, conn(hook), hook)).rejects.toThrow(/callback/);
    const slice = params(2, { hookConfig: { program: pk(), flags: HOOK_FLAGS.BEFORE_SWAP, feeMin: 0, feeMax: 0, maxCu: 20_000, accountsLen: 3 }, hookAccounts: [] }); await expect(buildAtomicDeploy(cfg, conn(slice), slice)).rejects.toThrow(/hookAccounts length/);
    const supply = params(2, { initialLpSupply: new BN(1) }); await expect(buildAtomicDeploy(cfg, conn(supply), supply)).rejects.toThrow(/InitialLiquidityTooSmall/);
  });
  test("[N03] occupied pool / LP mint address, missing or foreign config, bad config layout, missing mint", async () => {
    const p = params(2);
    const [poolPda] = derivePoolPda(cfg.programs.cofferPool, p.config, p.poolId); const [lpMint] = deriveLpMint(cfg.programs.cofferPool, poolPda);
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config, { occupied: new Map([[poolPda.toBase58(), { owner: cfg.programs.cofferPool, data: Buffer.alloc(2304) }]]) }), p)).rejects.toThrow(/already exists/);
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config, { occupied: new Map([[poolPda.toBase58(), { owner: pk(), data: Buffer.alloc(1) }]]) }), p)).rejects.toThrow(/foreign account/);
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config, { occupied: new Map([[lpMint.toBase58(), { owner: TOKEN_2022_PROGRAM_ID, data: Buffer.alloc(82) }]]) }), p)).rejects.toThrow(/already exists/);
    // a pre-funded system account with no data is fine
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config, { occupied: new Map([[poolPda.toBase58(), { owner: SystemProgram.programId, data: Buffer.alloc(0) }]]) }), p)).resolves.toBeDefined();
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config, { config: null }), p)).rejects.toThrow(/missing config/);
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config, { config: { owner: pk(), data: Buffer.alloc(POOL_CONFIG_LEN) } }), p)).rejects.toThrow(/config owner/);
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config, { config: { owner: cfg.programs.cofferPool, data: Buffer.alloc(POOL_CONFIG_LEN) } }), p)).rejects.toThrow(/config layout/);
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config, { config: { owner: cfg.programs.cofferPool, data: Buffer.alloc(100) } }), p)).rejects.toThrow(/config layout/);
    const noPrograms = params(2); delete noPrograms.tokenPrograms; delete noPrograms.seedMintSnapshots; delete noPrograms.seedEpoch;
    await expect(buildAtomicDeploy(cfg, fakeConnection(noPrograms.config), noPrograms)).rejects.toThrow(/does not exist/);
  });
  test("[N04] the dont-front assertion rejects a writable marker", async () => {
    const p = params(2, { jitoDontFront: true }); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    const tx = r.transactions[0];
    const idx = tx.message.staticAccountKeys.findIndex((k) => k.equals(JITO_DONT_FRONT));
    const header = tx.message.header;
    // move the marker into the writable non-signer range by rewriting the header counts
    const forged = new VersionedTransaction(Object.assign(Object.create(Object.getPrototypeOf(tx.message)), tx.message, { header: { ...header, numReadonlyUnsignedAccounts: 0 } }));
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(() => assertDontFrontReadOnly(forged)).toThrow();
  });
});

/** A pool account image that `verifyCreatedPool` accepts for `expected`. */
function image(expected: ExpectedPoolIdentity, len = POOL_LEN_V61, o: { swapsEnabled?: boolean; admin?: PublicKey } = {}): Buffer {
  const b = Buffer.alloc(len);
  POOL_ACCOUNT_DISCRIMINATOR.copy(b, 0);
  expected.config.toBuffer().copy(b, POOL_LAYOUT.CONFIG.offset);
  b[POOL_LAYOUT.TOKEN_COUNT.offset] = expected.mints.length;
  b.writeBigUInt64LE(expected.poolId, POOL_LAYOUT.POOL_ID.offset);
  b.writeUInt32LE(expected.swapFeeRate, POOL_LAYOUT.SWAP_FEE_RATE.offset);
  b[POOL_LAYOUT.POOL_ENABLED.offset] = 1; b[POOL_LAYOUT.SWAPS_ENABLED.offset] = (o.swapsEnabled ?? true) ? 1 : 0;
  (o.admin ?? expected.poolAdmin).toBuffer().copy(b, POOL_LAYOUT.POOL_ADMIN.offset);
  expected.mints.forEach((m, i) => {
    const s = POOL_LAYOUT.TOKENS.offset + i * TOKEN_SLOT_LAYOUT.TOTAL;
    m.toBuffer().copy(b, s + TOKEN_SLOT_LAYOUT.MINT.offset); expected.tokenPrograms[i].toBuffer().copy(b, s + TOKEN_SLOT_LAYOUT.TOKEN_PROGRAM.offset);
    b.writeBigUInt64LE(expected.weights[i], s + TOKEN_SLOT_LAYOUT.NORMALIZED_WEIGHT.offset);
  });
  return b;
}

describe("pool identity (I-08)", () => {
  const expectedOf = (): ExpectedPoolIdentity => ({
    programId: cfg.programs.cofferPool, config: pk(), poolId: 7n, poolAdmin: pk(), mints: [pk(), pk()], tokenPrograms: [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID],
    weights: [6000n, 4000n], swapFeeRate: 3000, swapsEnabled: true,
  });
  const addrOf = (e: ExpectedPoolIdentity) => { const s = Buffer.alloc(8); s.writeBigUInt64LE(e.poolId); return PublicKey.findProgramAddressSync([Buffer.from("cubic_pool"), e.config.toBuffer(), s], e.programId)[0]; };
  test("[P12] a matching 2304-byte image verifies (and the 1683-byte prefix too)", async () => {
    const e = expectedOf(); const addr = addrOf(e);
    const v = validatePoolIdentity(addr, { owner: e.programId, data: image(e) }, e);
    expect(v.poolId).toBe("7"); expect(v.tokenCount).toBe(2); expect(v.swapsEnabled).toBe(true); expect(v.tokens[1].tokenProgram).toBe(TOKEN_2022_PROGRAM_ID.toBase58());
    validatePoolIdentity(addr, { owner: e.programId, data: image(e, POOL_LEN_V5) }, e);
    const viaConn = await verifyCreatedPool({ getAccountInfo: async () => ({ owner: e.programId, data: image(e), executable: false, lamports: 1 }) }, addr, e);
    expect(viaConn.config).toBe(e.config.toBase58());
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: image(e, POOL_LEN_V61, { swapsEnabled: false }) }, { ...e, swapsEnabled: undefined })).not.toThrow();
  });
  test("[P13] random pool ids are 8-byte u64 and differ", () => {
    const a = randomPoolId(), b = randomPoolId();
    expect(a.bitLength()).toBeLessThanOrEqual(64); expect(a.eq(b)).toBe(false);
    expect(randomPoolIdU64() <= 0xffff_ffff_ffff_ffffn).toBe(true);
  });
  test("[N05] every divergence is named: PDA, owner, layout, discriminator, config, pool_id, admin, fee, launch state, mint, program, weight", async () => {
    const e = expectedOf(); const addr = addrOf(e); const ok = image(e);
    const mut = (f: (b: Buffer) => void) => { const b = Buffer.from(ok); f(b); return b; };
    expect(() => validatePoolIdentity(pk(), { owner: e.programId, data: ok }, e)).toThrow(/mismatch: PDA/);
    expect(() => validatePoolIdentity(addr, { owner: pk(), data: ok }, e)).toThrow(/program owner/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: Buffer.alloc(1154) }, e)).toThrow(/account layout/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: mut((b) => { b[0] ^= 1; }) }, e)).toThrow(/discriminator/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: mut((b) => pk().toBuffer().copy(b, POOL_LAYOUT.CONFIG.offset)) }, e)).toThrow(/config/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: mut((b) => b.writeBigUInt64LE(8n, POOL_LAYOUT.POOL_ID.offset)) }, e)).toThrow(/pool_id/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: image(e, POOL_LEN_V61, { admin: pk() }) }, e)).toThrow(/pool_admin/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: mut((b) => b.writeUInt32LE(1, POOL_LAYOUT.SWAP_FEE_RATE.offset)) }, e)).toThrow(/swap fee/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: image(e, POOL_LEN_V61, { swapsEnabled: false }) }, e)).toThrow(/launch state/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: mut((b) => pk().toBuffer().copy(b, POOL_LAYOUT.TOKENS.offset + TOKEN_SLOT_LAYOUT.TOTAL)) }, e)).toThrow(/mint\[1\]/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: mut((b) => TOKEN_PROGRAM_ID.toBuffer().copy(b, POOL_LAYOUT.TOKENS.offset + TOKEN_SLOT_LAYOUT.TOTAL + 32)) }, e)).toThrow(/token program\[1\]/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: mut((b) => b.writeBigUInt64LE(1n, POOL_LAYOUT.TOKENS.offset + 64)) }, e)).toThrow(/weight\[0\]/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: mut((b) => { b[POOL_LAYOUT.TOKEN_COUNT.offset] = 3; }) }, e)).toThrow(/token count/);
    await expect(verifyCreatedPool({ getAccountInfo: async () => null }, addr, e)).rejects.toThrow(/missing after confirmation/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: ok }, { ...e, weights: [1n] })).toThrow(/identity lengths/);
    expect(() => validatePoolIdentity(addr, { owner: e.programId, data: ok }, { ...e, poolId: -1n })).toThrow(/u64/);
  });
  test("[N06] v0 size accounting helpers agree with serialize() where it does not throw", async () => {
    const p = params(2); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    const tx = r.transactions[0];
    expect(v0WireSize(tx.message as any)).toBe(tx.serialize().length);
    expect(v0AccountCount(tx.message as any)).toBe(tx.message.staticAccountKeys.length);
  });
});

describe("current source seed combinations (concentration-factor-20261102)", () => {
  function extendedMint(parts: Array<[number, Buffer]>) {
    const base = Buffer.alloc(166); base[45] = 1; base[165] = 1;
    return Buffer.concat([base, ...parts.map(([t, body]) => { const h = Buffer.alloc(4); h.writeUInt16LE(t); h.writeUInt16LE(body.length, 2); return Buffer.concat([h, body]); })]);
  }
  function feeBody() {
    const b = Buffer.alloc(108);
    b.writeBigUInt64LE(100n, 80); b.writeUInt16LE(1000, 88);
    b.writeBigUInt64LE(10n, 90); b.writeBigUInt64LE(100n, 98); b.writeUInt16LE(5000, 106);
    return b;
  }
  function feeParams() {
    const p = params(2, { seedAmounts: [new BN(1500), new BN(1)], virtualBalances: [new BN(1100), new BN(1000)] });
    p.tokenPrograms[0] = TOKEN_2022_PROGRAM_ID;
    const fee = feeBody(); fee.writeBigUInt64LE(1000n, 80); fee.writeBigUInt64LE(1000n, 98);
    p.seedMintSnapshots[0] = { address: p.mints[0], owner: TOKEN_2022_PROGRAM_ID, data: extendedMint([[1, fee]]) };
    p.seedEpoch = 10n;
    return p;
  }
  test("gross seed may exceed virtual balance when the epoch-selected NET is below it", async () => {
    const p = feeParams();
    const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    expect(r.seedSnapshot.netAmounts).toEqual([750n, 1n]);
    expect(r.seedSnapshot.epoch).toBe(10n);
    expect(r.transactions.every(t => t.message.header.numRequiredSignatures === 1)).toBe(true);
    expect(r.txSizes.every(s => s <= SOLANA_TX_LIMIT)).toBe(true);
    p.seedEpoch = 9n; // old schedule credits 1350, above V=1100
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config), p)).rejects.toThrow(/net seedAmounts\[0\].*6104/);
  });
  test("refuses wrong owners, order, epoch, decimals, account-only/malformed/unsupported extensions and zero credit", async () => {
    const p = feeParams();
    for (const mutated of [
      { ...p, seedEpoch: -1n },
      { ...p, seedMintSnapshots: [...p.seedMintSnapshots].reverse() },
      { ...p, tokenPrograms: [TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID] },
      { ...p, tokenDecimals: [9, 0] },
      { ...p, seedMintSnapshots: [{ ...p.seedMintSnapshots[0], owner: pk() }, p.seedMintSnapshots[1]] },
    ]) await expect(buildAtomicDeploy(cfg, fakeConnection(p.config), mutated)).rejects.toThrow();
    for (const data of [extendedMint([[1, Buffer.alloc(107)]]), extendedMint([[8, Buffer.from([1])]]), extendedMint([[28, Buffer.alloc(32)]]), extendedMint([[9, Buffer.alloc(0)]])]) {
      await expect(buildAtomicDeploy(cfg, fakeConnection(p.config), { ...p, seedMintSnapshots: [{ ...p.seedMintSnapshots[0], data }, p.seedMintSnapshots[1]] })).rejects.toThrow();
    }
    const data = Buffer.from(p.seedMintSnapshots[0].data); data.writeUInt16LE(10_000, 170 + 106);
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config), { ...p, seedAmounts: [new BN(1), new BN(0)], seedMintSnapshots: [{ ...p.seedMintSnapshots[0], data }, p.seedMintSnapshots[1]] })).rejects.toThrow(/zero net/);
  });
  test("paused zero-seed slots are admitted structurally; positive transfers and malformed zero slots reject", async () => {
    const p = params(2, { seedAmounts: [new BN(1000), new BN(0)] });
    const paused = Buffer.alloc(33); paused[32] = 1;
    p.tokenPrograms[1] = TOKEN_2022_PROGRAM_ID;
    p.seedMintSnapshots[1] = { address: p.mints[1], owner: TOKEN_2022_PROGRAM_ID, data: extendedMint([[26, paused]]) };
    const result = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    expect(result.seedSnapshot.netAmounts).toEqual([1000n, 0n]);
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config), { ...p, seedAmounts: [new BN(1000), new BN(1)] })).rejects.toThrow(/paused/);
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config), { ...p, seedMintSnapshots: [p.seedMintSnapshots[0], { ...p.seedMintSnapshots[1], owner: pk() }] })).rejects.toThrow(/owner/);
    await expect(buildAtomicDeploy(cfg, fakeConnection(p.config), { ...p, seedMintSnapshots: [p.seedMintSnapshots[0], { ...p.seedMintSnapshots[1], data: extendedMint([[26, Buffer.alloc(32)]]) }] })).rejects.toThrow();
  });
  test("swap-only native hooks require OnRegister budget and charge it to split initialization", async () => {
    const hookProgram = pk();
    const p = params(10, { hookConfig: { program: hookProgram, flags: HOOK_FLAGS.BEFORE_SWAP, feeMin: 0, feeMax: 0, maxCu: 20000, accountsLen: 2 }, hookAccounts: [{ pubkey: hookProgram, isSigner: false, isWritable: false }, { pubkey: hookCallerPda(hookProgram, cfg.programs.cofferPool)[0], isSigner: false, isWritable: false }] });
    const reader = () => fakeConnection(p.config, { occupied: new Map([[hookProgram.toBase58(), { owner: SystemProgram.programId, data: Buffer.alloc(0), executable: true }]]) });
    await expect(buildAtomicDeploy(cfg, reader(), p)).rejects.toThrow(/externalCpiTraceBudget.*OnRegister/);
    const result = await buildAtomicDeploy(cfg, reader(), { ...p, externalCpiTraceBudget: 40 });
    expect(result.layout).toBe("alt-2");
    expect(result.traces.every(t => t <= TRACE_BUDGET)).toBe(true);
    // Independent source-derived placement: registration belongs to init,
    // while BEFORE_SWAP alone causes no seed callback.
    const initIndex = result.instructions.findIndex(ixs => discs(ixs).includes(INIT_DISC));
    const seedIndex = result.instructions.findIndex(ixs => discs(ixs).includes(SEED_DISC));
    expect(initIndex).not.toBe(seedIndex);
    for (const index of [initIndex, seedIndex]) {
      const ixs = result.instructions[index];
      const ataCount = ixs.filter(ix => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).length;
      const cbCount = ixs.filter(ix => ix.programId.equals(ComputeBudgetProgram.programId)).length;
      const expected = ATA_CREATE_TRACE * ataCount + cbCount + (index === initIndex ? INIT_POOL_TRACE + 40 : seedTrace(10));
      expect(result.traces[index]).toBe(expected);
    }
    await expect(buildAtomicDeploy(cfg, reader(), { ...p, externalCpiTraceBudget: 60 })).rejects.toThrow(/no deploy layout fits/);
  });
  test("armed Token-2022 amount-seeded tail follows the native hook slice and enters ALT sizing", async () => {
    const p = params(2);
    const transferHook = pk(), nativeHook = pk();
    const hookBody = Buffer.alloc(64); transferHook.toBuffer().copy(hookBody, 32);
    p.tokenPrograms[0] = TOKEN_2022_PROGRAM_ID;
    p.seedMintSnapshots[0] = { address: p.mints[0], owner: TOKEN_2022_PROGRAM_ID, data: extendedMint([[14, hookBody]]) };
    p.hookConfig = { program: nativeHook, flags: HOOK_FLAGS.BEFORE_ADD_LIQUIDITY, feeMin: 0, feeMax: 0, maxCu: 20_000, accountsLen: 2 };
    p.hookAccounts = [{ pubkey: nativeHook, isSigner: false, isWritable: false }, { pubkey: hookCallerPda(nativeHook, cfg.programs.cofferPool)[0], isSigner: false, isWritable: false }];
    p.externalCpiTraceBudget = 4;
    const { getExtraAccountMetaAddress } = await import("@solana/spl-token");
    const registryAddress = getExtraAccountMetaAddress(p.mints[0], transferHook);
    const entry = Buffer.alloc(35); entry[0] = 1; entry[1] = 2; entry[2] = 8; entry[3] = 8;
    const registry = Buffer.alloc(16 + 35); Buffer.from([105,37,101,197,75,251,102,26]).copy(registry); registry.writeUInt32LE(39, 8); registry.writeUInt32LE(1, 12); entry.copy(registry, 16);
    const [pool] = derivePoolPda(cfg.programs.cofferPool,p.config,p.poolId);
    const vault = deriveAta(pool,p.mints[0],TOKEN_2022_PROGRAM_ID);
    const vaultData = Buffer.alloc(171); p.mints[0].toBuffer().copy(vaultData); pool.toBuffer().copy(vaultData,32); vaultData[108] = 1; vaultData[165] = 2; vaultData.writeUInt16LE(8,166); vaultData.writeUInt16LE(1,168); vaultData[170] = 1;
    const conn = fakeConnection(p.config, { occupied: new Map([[registryAddress.toBase58(), { owner: transferHook, data: registry }], [transferHook.toBase58(), { owner: SystemProgram.programId, data: Buffer.alloc(0), executable: true }], [nativeHook.toBase58(), { owner: SystemProgram.programId, data: Buffer.alloc(0), executable: true }], [vault.toBase58(), { owner: TOKEN_2022_PROGRAM_ID, data: vaultData }]]) });
    const r = await buildAtomicDeploy(cfg, conn, p);
    const seed = r.instructions.flat().find(i => i.data.subarray(0, 8).toString("hex") === SEED_DISC)!;
    expect(seed.keys.slice(5 + 4 * 2, 5 + 4 * 2 + 2)).toEqual(p.hookAccounts);
    const amount = Buffer.alloc(8); amount.writeBigUInt64LE(1000n);
    const expected = PublicKey.findProgramAddressSync([amount], transferHook)[0];
    expect(r.seedSnapshot.token2022Accounts.some(m => m.pubkey.equals(expected))).toBe(true);
    expect(r.seedSnapshot.token2022Accounts.some(m => m.pubkey.toBase58() === "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr")).toBe(true);
    expect(seed.keys.slice(5 + 4 * 2 + 2)).toEqual(r.seedSnapshot.token2022Accounts);
    expect(r.txSizes.every(s => s <= SOLANA_TX_LIMIT)).toBe(true);
    await expect(buildAtomicDeploy(cfg, conn, { ...p, seedExtraAccounts: [] })).rejects.toThrow(/exact resolved/);
    await expect(buildAtomicDeploy(cfg, conn, { ...p, externalCpiTraceBudget: 0 })).rejects.toThrow(/externalCpiTraceBudget/);
  });
});

describe("seed log budget (layout auto, 2026-12-02)", () => {
  /** A Token-2022 mint with a PermanentDelegate extension (an xStocks-like mint: its new ATAs log the delegate warning). */
  function permanentDelegateMint(decimals = 8): Buffer {
    const base = Buffer.alloc(166); base[44] = decimals; base[45] = 1; base[165] = 1;
    const tlv = Buffer.alloc(4 + 32); tlv.writeUInt16LE(12); tlv.writeUInt16LE(32, 2); pk().toBuffer().copy(tlv, 4);
    return Buffer.concat([base, tlv]);
  }
  function t22Params(n: number, extra: Record<string, unknown> = {}) {
    const p = params(n, { virtualBalances: Array(n).fill(new BN(10).pow(new BN(9))), ...extra });
    p.tokenPrograms = Array(n).fill(TOKEN_2022_PROGRAM_ID);
    p.seedMintSnapshots = p.mints.map((address: PublicKey) => ({ address, owner: TOKEN_2022_PROGRAM_ID, data: permanentDelegateMint() }));
    return p;
  }
  /** The six xStocks mints of the RWA fixtures, with their real mainnet account bytes. */
  function xStocksParams(extra: Record<string, unknown> = {}) {
    const picked = rwaProfiles.records.map((r, i) => ({ r, i })).filter(({ r }) => r.issuer === "xStocks");
    expect(picked.length).toBe(6);
    const mints = picked.map(({ r }) => new PublicKey(r.mint));
    return params(6, {
      mints, tokenPrograms: Array(6).fill(TOKEN_2022_PROGRAM_ID), virtualBalances: Array(6).fill(new BN(10).pow(new BN(9))),
      seedMintSnapshots: picked.map(({ r, i }) => ({ address: new PublicKey(r.mint), owner: TOKEN_2022_PROGRAM_ID, data: Buffer.from(rwaMints.result.value[i].data[0], "base64") })),
      ...extra,
    });
  }
  const initIndexOf = (r: { instructions: { data: Buffer }[][] }) => r.instructions.findIndex((ixs) => discs(ixs).includes(INIT_DISC));
  /** The instruction kinds of the seed transaction, as `estimateDeployLogBytes` takes them. */
  const seedShape = (r: { instructions: { programId: PublicKey; data: Buffer }[][]; seedTxIndex: number }) => {
    const ixs = r.instructions[r.seedTxIndex - 1];
    return {
      computeBudgetIxs: ixs.filter((ix) => ix.programId.equals(ComputeBudgetProgram.programId)).length, ataCreates: atasIn(ixs),
      initializePool: discs(ixs).includes(INIT_DISC), seedLiquidity: discs(ixs).includes(SEED_DISC), setSwapsEnabled: discs(ixs).includes(SET_SWAPS_DISC),
    };
  };

  test("[L01] n=2 plain SPL stays single: the whole deploy is under the budget", async () => {
    const p = params(2); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    expect(r.layout).toBe("single");
    expect(r.estimatedSeedTxLogBytes).toBe(estimateDeployLogBytes({ tokenCount: 2, lpMetadata: LP_METADATA_GOOD }, seedShape(r)));
    expect(r.estimatedSeedTxLogBytes).toBe(8527); expect(r.seedLogBudgetExceeded).toBe(false);
    // n=2 with two permanent-delegate mints too
    const t = t22Params(2); expect((await buildAtomicDeploy(cfg, fakeConnection(t.config), t)).layout).toBe("single");
  });

  test("[L02] n=3 Token-2022 with a permanent delegate: split — vault ATAs in tx1, init + LP ATA + seed atomic in tx2", async () => {
    const p = t22Params(3); const conn = fakeConnection(p.config);
    const r = await buildAtomicDeploy(cfg, conn, p);
    expect(r.layout).toBe("split"); expect(r.transactions.length).toBe(2); expect(r.seedTxIndex).toBe(2); expect(r.poolTxCount).toBe(1);
    expect(r.altAddress).toBeNull(); expect(r.altAddresses).toEqual([]);
    expect(r.transactions.every((tx) => tx.message.addressTableLookups.length === 0)).toBe(true);
    // tx1: the three vault ATA creations and nothing else
    expect(r.instructions[0].length).toBe(3); expect(atasIn(r.instructions[0])).toBe(3);
    expect(r.instructions[0].map((ix) => ix.keys[1].pubkey.toBase58())).toEqual(r.vaults.map(String));
    // tx2: CU limit, init (tx index 1, as every multi-transaction layout), the LP ATA only, the seed
    expect(initIndexOf(r)).toBe(1);
    expect(discs(r.instructions[1]).filter((d) => d === INIT_DISC || d === SEED_DISC)).toEqual([INIT_DISC, SEED_DISC]);
    expect(atasIn(r.instructions[1])).toBe(1);
    expect(r.instructions[1].find((ix) => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID))!.keys[1].pubkey.equals(r.userLpAccount)).toBe(true);
    expect(r.vaultAtasInTx1).toBe(3); expect(r.computeBudgetInTx2).toBe(true);
    expect(r.traces).toEqual([ATA_CREATE_TRACE * 3, INIT_POOL_TRACE + ATA_CREATE_TRACE + seedTrace(3) + 1]);
    expect(r.txSizes.every((s) => s <= SOLANA_TX_LIMIT)).toBe(true); expect(r.txSizes[1]).toBeLessThanOrEqual(SOLANA_TX_LIMIT - 32);
    expect(r.estimatedSeedTxLogBytes).toBeLessThanOrEqual(SEED_LOG_BUDGET); expect(r.seedLogBudgetExceeded).toBe(false);
    expect(r.estimatedSeedTxLogBytes).toBe(estimateDeployLogBytes({ tokenCount: 3, lpMetadata: LP_METADATA_GOOD }, seedShape(r)));
    // no table, so no recent slot is needed; the bundle is the pool transaction alone
    expect(conn.calls).not.toContain("getSlot");
    expect(bundleTransactions(r)).toEqual([r.transactions[1]]);
    // all-in-one (what auto built before) would be 10,334 B estimated
    const single = await buildAtomicDeploy(cfg, fakeConnection(p.config), { ...p, layout: "single" });
    expect(single.layout).toBe("single"); expect(single.estimatedSeedTxLogBytes).toBe(10_334); expect(single.seedLogBudgetExceeded).toBe(true);
  });

  test("[L02b] n=3..5 plain SPL fit split too; the paused launch keeps set_swaps_enabled next to the seed", async () => {
    for (const n of [3, 4, 5]) {
      const p = params(n, { swapsEnabledAtLaunch: false }); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
      expect([n, r.layout]).toEqual([n, "split"]);
      expect(discs(r.instructions[1]).slice(-2)).toEqual([SEED_DISC, SET_SWAPS_DISC]);
      expect(r.estimatedSeedTxLogBytes).toBeLessThanOrEqual(SEED_LOG_BUDGET);
      expect(r.traces.every((t) => t <= TRACE_BUDGET)).toBe(true); expect(r.txSizes.every((s) => s <= SOLANA_TX_LIMIT)).toBe(true);
    }
  });

  test("[L03] n=6 real xStocks mints: alt-1 with the vault ATAs the budget needs spilled next to the ALT", async () => {
    const p = xStocksParams(); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    expect(r.layout).toBe("alt-1"); expect(r.transactions.length).toBe(2); expect(initIndexOf(r)).toBe(1);
    expect(r.estimatedSeedTxLogBytes).toBeLessThanOrEqual(SEED_LOG_BUDGET); expect(r.seedLogBudgetExceeded).toBe(false);
    // the smallest spill that fits: 5 vault ATAs in tx1, 1 vault + the LP ATA with the seed
    expect(r.vaultAtasInTx1).toBe(5);
    expect(atasIn(r.instructions[0])).toBe(5); expect(atasIn(r.instructions[1])).toBe(2);
    expect(r.estimatedSeedTxLogBytes).toBe(estimateDeployLogBytes({ tokenCount: 6, lpMetadata: LP_METADATA_GOOD }, seedShape(r)));
    expect(r.traces.every((t) => t <= TRACE_BUDGET)).toBe(true); expect(r.txSizes.every((s) => s <= SOLANA_TX_LIMIT)).toBe(true);
    // the 4Pup8z / 4ukpLq shape (every ATA with the seed) is what explicit "alt" still builds
    const old = await buildAtomicDeploy(cfg, fakeConnection(p.config), { ...p, layout: "alt" });
    expect(old.layout).toBe("alt-1"); expect(old.vaultAtasInTx1).toBe(0); expect(old.seedLogBudgetExceeded).toBe(true);
  });

  test("[L04] n=10: alt-2, the seed transaction under the budget, every trace within TRACE_BUDGET", async () => {
    for (const extra of [{}, { swapsEnabledAtLaunch: false, computeUnitPrice: 1_000, lpMetadata: LP_METADATA_MAX }]) {
      const p = t22Params(10, extra); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
      expect(r.layout).toBe("alt-2"); expect(initIndexOf(r)).toBe(1); expect(r.seedTxIndex).toBe(3);
      expect(r.estimatedSeedTxLogBytes).toBeLessThanOrEqual(SEED_LOG_BUDGET); expect(r.seedLogBudgetExceeded).toBe(false);
      expect(r.traces.every((t) => t <= TRACE_BUDGET)).toBe(true); expect(r.txSizes.every((s) => s <= SOLANA_TX_LIMIT)).toBe(true);
      // the minimum the budget needs (8 of 10) sits next to init; the seed keeps 2 vault ATAs + the LP ATA
      expect(r.vaultAtasInTx1).toBe(8); expect(atasIn(r.instructions[1])).toBe(8); expect(atasIn(r.instructions[2])).toBe(3);
      expect(discs(r.instructions[1])[r.instructions[1].length - 9]).toBe(INIT_DISC); // init before its 8 ATAs
    }
  });

  test("[L05] hook code in the seed: no layout meets the budget, the budget-free search builds what it built before", async () => {
    const hookProgram = pk();
    const hookConfig = { program: hookProgram, flags: HOOK_FLAGS.BEFORE_SWAP | HOOK_FLAGS.BEFORE_ADD_LIQUIDITY, feeMin: 0, feeMax: 0, maxCu: 20_000, accountsLen: 2 };
    const hookAccounts = [{ pubkey: hookProgram, isSigner: false, isWritable: false }, { pubkey: hookCallerPda(hookProgram, cfg.programs.cofferPool)[0], isSigner: false, isWritable: false }];
    const occupied = new Map([[hookProgram.toBase58(), { owner: SystemProgram.programId, data: Buffer.alloc(0), executable: true }]]);
    for (const [n, layout, atas] of [[2, "single", [3]], [6, "alt-1", [0, 7]], [10, "alt-2", [0, 2, 9]]] as const) {
      const p = params(n, { hookConfig, hookAccounts, externalCpiTraceBudget: 2 });
      const conn = fakeConnection(p.config, { occupied });
      const r = await buildAtomicDeploy(cfg, conn, p);
      expect([n, r.layout, r.instructions.map(atasIn)]).toEqual([n, layout, atas]);
      expect(r.estimatedSeedTxLogBytes).toBe(Infinity); expect(r.seedLogBudgetExceeded).toBe(true);
      // a seed transaction that runs hook code is unbounded in every layout: no budgeted pass ran
      if (n === 2) expect(conn.calls).not.toContain("getSlot");
    }
  });

  test("[L06] a swap-only native hook: OnRegister runs in init (unknown log), the deploy keeps its layout of before and reports it", async () => {
    const hookProgram = pk();
    const p = params(2, {
      hookConfig: { program: hookProgram, flags: HOOK_FLAGS.BEFORE_SWAP, feeMin: 0, feeMax: 0, maxCu: 20_000, accountsLen: 2 },
      hookAccounts: [{ pubkey: hookProgram, isSigner: false, isWritable: false }, { pubkey: hookCallerPda(hookProgram, cfg.programs.cofferPool)[0], isSigner: false, isWritable: false }],
      externalCpiTraceBudget: 6,
    });
    const occupied = new Map([[hookProgram.toBase58(), { owner: SystemProgram.programId, data: Buffer.alloc(0), executable: true }]]);
    const r = await buildAtomicDeploy(cfg, fakeConnection(p.config, { occupied }), p);
    expect(r.layout).toBe("single"); expect(initIndexOf(r)).toBe(0);
    expect(discs(r.instructions[0])).toContain(SEED_DISC);
    expect(r.estimatedSeedTxLogBytes).toBe(Infinity); expect(r.seedLogBudgetExceeded).toBe(true);
    const s = await buildAtomicDeploy(cfg, fakeConnection(p.config, { occupied }), { ...p, allowSplit: false });
    expect(s.layout).toBe("single"); expect(s.estimatedSeedTxLogBytes).toBe(Infinity); expect(s.seedLogBudgetExceeded).toBe(true);
  });

  test("[L07] explicit layouts ignore the budget and report it", async () => {
    const p3 = t22Params(3, { layout: "single" });
    const single = await buildAtomicDeploy(cfg, fakeConnection(p3.config), p3);
    expect(single.layout).toBe("single"); expect(atasIn(single.instructions[0])).toBe(4);
    expect(single.estimatedSeedTxLogBytes).toBeGreaterThan(SEED_LOG_BUDGET); expect(single.seedLogBudgetExceeded).toBe(true);
    const p5 = params(5, { layout: "alt" });
    const alt = await buildAtomicDeploy(cfg, fakeConnection(p5.config), p5);
    expect(alt.layout).toBe("alt-1"); expect(alt.vaultAtasInTx1).toBe(0); expect(atasIn(alt.instructions[1])).toBe(6);
    expect(alt.estimatedSeedTxLogBytes).toBe(13_948); expect(alt.seedLogBudgetExceeded).toBe(true);
    const p2 = params(2, { layout: "alt" });
    const alt2 = await buildAtomicDeploy(cfg, fakeConnection(p2.config), p2);
    expect(alt2.layout).toBe("alt-1"); expect(alt2.seedLogBudgetExceeded).toBe(false);
  });

  test("[L08] no budgeted layout fits the packet / trace limits (n=9, allowSplit false): the budget-free alt-1 still builds", async () => {
    const p = params(9, { allowSplit: false }); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    expect(r.layout).toBe("alt-1"); expect(r.traces.every((t) => t <= TRACE_BUDGET)).toBe(true);
    expect(r.seedLogBudgetExceeded).toBe(true); expect(r.estimatedSeedTxLogBytes).toBeGreaterThan(SEED_LOG_BUDGET);
  });

  test("[L09] a pre-funded pool PDA: init costs 2 more trace slots and ~200 more log bytes", async () => {
    const p = params(2);
    const [poolPda] = derivePoolPda(cfg.programs.cofferPool, p.config, p.poolId);
    const plain = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    const funded = await buildAtomicDeploy(cfg, fakeConnection(p.config, { occupied: new Map([[poolPda.toBase58(), { owner: SystemProgram.programId, data: Buffer.alloc(0) }]]) }), p);
    expect(funded.layout).toBe("single");
    expect(funded.traces[0]).toBe(plain.traces[0] + 2);
    expect(funded.estimatedSeedTxLogBytes).toBe(plain.estimatedSeedTxLogBytes + PREFUNDED_ACCOUNT_LOG_BYTES);
  });

  test("[L10] sendAtomicDeploy lands split as vault ATAs, then init + seed; no slot wait, the pool is verified after tx2", async () => {
    const p = t22Params(3); const r = await buildAtomicDeploy(cfg, fakeConnection(p.config), p);
    expect(r.layout).toBe("split");
    const calls: string[] = [];
    let sent = 0;
    const conn = {
      async sendRawTransaction() { calls.push("send"); return `sig${++sent}`; },
      async confirmTransaction() { calls.push("confirm"); return { value: { err: null } }; },
      async getSlot() { calls.push("getSlot"); return 1; },
      async getTransaction() { return { meta: { computeUnitsConsumed: 7 } }; },
      async getAccountInfo() { calls.push("verify"); return { owner: r.expectedIdentity.programId, data: image(r.expectedIdentity), executable: false, lamports: 1 }; },
    };
    const out = await sendAtomicDeploy(conn, r.transactions, r);
    expect(out.signatures).toEqual(["sig1", "sig2"]);
    expect(calls).toEqual(["send", "confirm", "send", "confirm", "verify", "verify"]);
  });
});

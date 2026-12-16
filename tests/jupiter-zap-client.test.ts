/** `JupiterZapClient`: which builds it asks for, how it falls back, and how every failure is named. */
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { getExtraAccountMetaAddress, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { CofferPoolClient } from "../src/clients/CofferPoolClient";
import { RpcClient } from "../src/clients/RpcClient";
import { compileJupiterZap, JupiterNoRouteError, JupiterZapClient, type JupiterBuildRequest, type JupiterZapClientParams, type JupiterZapResult } from "../src/clients/jupiterZap";
import type { PoolInfo } from "../src/types/pool";
import { err, ok } from "../src/types/result";
import { fixtureHookExtras } from "../src/utils/hooks";
import { deriveAta } from "../src/utils/pda";
import { MEMO_PROGRAM_ID } from "../src/utils/transferProfile";
import { FakeChain, fakeBuild, key, lookupTable, USDC } from "./helpers/jupiterFixture";
import { bn, cfg, mockPool, type MockPoolOptions } from "./helpers/poolFixture";

const unwrap = <T>(result: JupiterZapResult<T>): T => { if (!result.ok) throw new Error(`${result.error.reason}: ${result.error.humanMessage}`); return result.data; };
const reasonOf = (result: JupiterZapResult<unknown>): string => (result.ok ? "ok" : result.error.reason);
const LP = 100_000_000_000n;

interface World {
  pool: PoolInfo; user: PublicKey; chain: FakeChain; asked: JupiterBuildRequest[]; client: JupiterZapClient;
  /** Units of output per unit of input. */
  rate: (request: JupiterBuildRequest) => number;
  /** Accounts a route takes, given the limit. They sit in a lookup table. */
  venue: (request: JupiterBuildRequest) => number;
  /** Venue labels, one per hop. */
  hops: (request: JupiterBuildRequest) => string[];
  /** Called before the normal answer; throw or return a reply to replace it. */
  intercept: (request: JupiterBuildRequest, signal?: AbortSignal) => unknown;
}

function world(options: MockPoolOptions = {}, change: (pool: PoolInfo) => void = () => undefined, params: Partial<JupiterZapClientParams> = {}): World {
  const pool = mockPool(options), user = key();
  pool.lookupTable = key();
  change(pool);
  const chain = FakeChain.forPool(pool, user).mint(USDC).hold(user, USDC, 10n ** 12n).hold(user, pool.lpMint, 10n * LP, pool.lpTokenProgram);
  const rpc = new RpcClient({ endpoint: "fake", connectionFactory: () => chain }), client = CofferPoolClient.fromSnapshot(cfg, pool, rpc);
  client.sync = async () => ok(pool);
  const programOf = (mint: PublicKey) => pool.tokens.find((t) => t.mint.equals(mint))?.tokenProgram ?? TOKEN_PROGRAM_ID;
  const w: World = {
    pool, user, chain, asked: [], rate: () => 0.999, venue: () => 8, hops: () => ["Whirlpool"], intercept: () => undefined,
    client: new JupiterZapClient({
      pool: client, ...params,
      fetchBuild: async (request, signal) => {
        w.asked.push(request);
        const other = w.intercept(request, signal);
        if (other !== undefined) return other;
        const venueAccounts = Array.from({ length: w.venue(request) }, key), table = key();
        chain.set(table, lookupTable(venueAccounts));
        const reply = fakeBuild(request, { out: BigInt(Math.floor(Number(request.amount) * w.rate(request))), venueAccounts, tables: [table], inputProgram: programOf(request.inputMint), outputProgram: programOf(request.outputMint) }) as any;
        reply.routePlan = w.hops(request).map((label) => ({ ...reply.routePlan[0], swapInfo: { ...reply.routePlan[0].swapInfo, label } }));
        return reply;
      },
    }),
  };
  return w;
}
const zapIn = (w: World, options: Partial<Parameters<JupiterZapClient["quoteZapIn"]>[0]> = {}) => w.client.quoteZapIn({ user: w.user, inputMint: USDC, amountIn: 1_000_000n, slippageBps: 50, ...options });
const zapOut = (w: World, options: Partial<Parameters<JupiterZapClient["quoteZapOut"]>[0]> = {}) => w.client.quoteZapOut({ user: w.user, lpAmount: LP, outputMint: USDC, slippageBps: 50, ...options });
const limits = (w: World) => w.asked.map((r) => r.maxAccounts);
const noRoute = (...mints: PublicKey[]) => (request: JupiterBuildRequest): unknown => (mints.some((m) => m.equals(request.outputMint) || m.equals(request.inputMint)) ? { error: "No routes found" } : undefined);

describe("quoteZapIn", () => {
  it("asks once per token and returns a zap that compiles", async () => {
    const w = world(), zap = unwrap(await zapIn(w));
    expect(w.asked.map((r) => [r.outputMint, r.taker, r.slippageBps, r.maxAccounts])).toEqual(w.pool.tokens.map((t) => [t.mint, w.user, 50, 24]));
    expect(zap.route).toBe("direct");
    expect(unwrap(compileJupiterZap({ zap, blockhash: key().toBase58() })).transaction.message.header.numRequiredSignatures).toBe(1);
    expect(zap.lookupTables).toHaveLength(3);
  });
  it("asks again once when the swaps do not match the pool", async () => {
    const w = world(); w.rate = (r) => (r.outputMint.equals(w.pool.tokens[1].mint) ? 0.5 : 0.999);
    const zap = unwrap(await zapIn(w));
    expect(w.asked).toHaveLength(4);
    expect(Number(zap.allocations[1]) / Number(zap.allocations[0])).toBeCloseTo(2, 1);
    expect(zap.leftovers.every((l) => Number(l.expected) < 0.01 * Number(zap.depositAmounts[l.tokenIndex!]))).toBe(true);
  });
  it("says so when the better split is too small for the pool", async () => {
    const w = world(); w.rate = (r) => (r.outputMint.equals(w.pool.tokens[1].mint) ? 1_000_000 : 1_000);
    expect(reasonOf(await zapIn(w, { amountIn: 500n }))).toBe("amount_too_small");
  });
  it("takes a smaller route only when the transaction does not fit, at the rates it already knows", async () => {
    const w = world(); w.venue = (r) => r.maxAccounts! - 2;
    expect(unwrap(await zapIn(w, { inputMint: w.pool.tokens[0].mint })).swaps[0].leg.request.maxAccounts).toBe(40);
    w.asked.length = 0; w.venue = (r) => (r.maxAccounts! > 18 ? 40 : 10); w.rate = (r) => (r.outputMint.equals(w.pool.tokens[1].mint) ? 0.5 : 0.999);
    expect(unwrap(await zapIn(w)).route).toBe("direct");
    // Two rounds at 24 to learn the rates, one at 18.
    expect(limits(w)).toEqual([24, 24, 24, 24, 18, 18]);
  });
  describe("when no step is left for the checks of the wallet", () => {
    /** A first-time wallet in a pool of six tokens: 62 steps with the shortest route, 63 through Scorch. */
    const crowded = (): World => {
      const w = world({ tokenCount: 6, tokenPrograms: Array(6).fill(TOKEN_2022_PROGRAM_ID) });
      w.chain.set(deriveAta(w.user, w.pool.lpMint, w.pool.lpTokenProgram!), null);
      w.venue = (r) => r.maxAccounts! - 14;
      w.hops = (r) => (r.maxAccounts! > 18 ? ["Scorch"] : ["Whirlpool"]);
      return w;
    };
    const steps = (zap: Parameters<typeof compileJupiterZap>[0]["zap"]) => unwrap(compileJupiterZap({ zap, blockhash: key().toBase58(), computeUnitPriceMicroLamports: 1 })).steps;

    it("takes a shorter route that pays about the same", async () => {
      const w = crowded(), zap = unwrap(await zapIn(w, { route: "pool" }));
      expect(limits(w)).toEqual([24, 18]);
      expect(zap.swaps[0].leg.hops[0].label).toBe("Whirlpool");
      expect(steps(zap)).toBe(62);
    });
    it.each<[string, (w: World) => void]>([
      ["costs too much", (w) => { w.rate = (r) => (r.maxAccounts! > 18 ? 0.999 : 0.98); }],
      ["does not exist", (w) => { w.intercept = (r) => (r.maxAccounts! > 18 ? undefined : { error: "No routes found" }); }],
      ["could not be loaded", (w) => { w.intercept = (r) => { if (r.maxAccounts! <= 18) throw new Error("429"); return undefined; }; }],
      ["is not shorter", (w) => { w.hops = () => ["Scorch"]; }],
      ["does not fit at all", (w) => { w.hops = (r) => (r.maxAccounts! > 18 ? ["Scorch"] : Array(4).fill("Whirlpool")); }],
    ])("keeps the one that fits when the shorter route %s", async (_, change) => {
      const w = crowded(); change(w);
      const zap = unwrap(await zapIn(w, { route: "pool" }));
      expect(limits(w)).toEqual([24, 18]);
      expect(zap.swaps[0].leg.request.maxAccounts).toBe(24);
      expect(steps(zap)).toBe(63);
    });
    it("keeps it when the shorter route pays less than the user has accepted", async () => {
      const w = crowded(); w.rate = (r) => (r.maxAccounts! > 18 ? 0.999 : 0.997);
      const { minimumLp } = unwrap(await zapIn(w, { route: "pool", maxAccounts: [24] }));
      expect(unwrap(await zapIn(w, { route: "pool" })).minimumLp).toBeLessThan(minimumLp);
      expect(unwrap(await zapIn(w, { route: "pool", minimumAccepted: minimumLp })).minimumLp).toBe(minimumLp);
    });
    it("asks nothing more when a lower limit would not change the route", async () => {
      const w = crowded(); w.venue = () => 2; w.hops = () => ["Scorch"];
      expect(steps(unwrap(await zapIn(w, { route: "pool" })))).toBe(63);
      expect(limits(w)).toEqual([24]);
    });
  });
  describe("when a heavy venue takes the last steps", () => {
    /** SOL into a pool of six tokens, seven accounts to open: 64 steps through Whirlpool, 65 through Scorch, which Jupiter picks at every limit. */
    const overfull = (): World => {
      const w = world({ tokenCount: 6, tokenPrograms: Array(6).fill(TOKEN_2022_PROGRAM_ID) });
      w.chain.set(deriveAta(w.user, w.pool.lpMint, w.pool.lpTokenProgram!), null).hold(w.user, NATIVE_MINT, 500n);
      w.hops = (r) => (r.excludeDexes ? ["Whirlpool"] : ["Scorch"]);
      return w;
    };
    const buy = (w: World, options: Parameters<typeof zapIn>[1] = {}) => zapIn(w, { inputMint: NATIVE_MINT, ...options });
    const asked = (w: World) => w.asked.map((r) => [r.maxAccounts, r.excludeDexes?.join()]);
    const HEAVY = "Scorch,Meteora DLMM";

    it("asks once more without the heavy venues, with the same checks", async () => {
      const w = overfull(); w.rate = (r) => (r.excludeDexes ? 0.997 : 0.999);
      const zap = unwrap(await buy(w)), compiled = unwrap(compileJupiterZap({ zap, blockhash: key().toBase58(), computeUnitPriceMicroLamports: 1 }));
      expect(asked(w)).toEqual([[24, undefined], [18, HEAVY]]);
      expect(w.asked.every((r) => r.dynamicSwap === false)).toBe(true);
      expect(compiled.steps).toBe(64);
      expect(compiled.transaction.message.header.numRequiredSignatures).toBe(1);
      expect(zap.swaps.map(({ leg }) => leg.hops.map((hop) => hop.label))).toEqual([["Whirlpool"]]);
      expect(zap.balanceFloors.some((floor) => floor.guarded)).toBe(true);
      expect(zap.swaps[0].leg.minOut).toBe((997_000n * 9_950n) / 10_000n);
      expect(reasonOf(await buy(w, { minimumAccepted: zap.minimumLp }))).toBe("ok");
      expect(reasonOf(await buy(w, { minimumAccepted: zap.minimumLp + 1n }))).toBe("price_moved");
    });
    it("keeps the limits of the caller", async () => {
      const w = overfull(); unwrap(await buy(w, { route: "pool", maxAccounts: [20] }));
      expect(asked(w)).toEqual([[20, undefined], [20, HEAVY]]);
    });
    it.each<[string, (w: World) => void]>([
      ["has no route", (w) => { w.intercept = (r) => (r.excludeDexes ? { error: "No routes found" } : undefined); }],
      ["is too long", (w) => { w.hops = (r) => (r.excludeDexes ? ["Whirlpool", "Whirlpool"] : ["Scorch"]); }],
      ["goes through the same venue", (w) => { w.hops = () => ["Scorch"]; }],
    ])("is too large when the lighter route %s, after three requests", async (_, change) => {
      const w = overfull(); change(w);
      expect(reasonOf(await buy(w))).toBe("too_large");
      expect(asked(w)).toEqual([[24, undefined], [18, HEAVY], [18, undefined]]);
    });
    it("still takes a usual route that fits under a lower limit", async () => {
      const w = overfull(); w.hops = (r) => (r.maxAccounts! > 18 ? ["Meteora DLMM"] : ["Raydium CLMM"]); w.intercept = (r) => (r.excludeDexes ? { error: "No routes found" } : undefined);
      expect(unwrap(await buy(w)).swaps[0].leg.hops[0].label).toBe("Raydium CLMM");
    });
    it.each<[string, unknown, string]>([["an outage", new Error("HTTP 429"), "build_failed"], ["a missing route", new JupiterNoRouteError(), "too_large"]])("names %s of the lighter route", async (_, error, reason) => {
      const w = overfull(); w.intercept = (r) => { if (r.excludeDexes) throw error; return undefined; };
      expect(reasonOf(await buy(w))).toBe(reason);
    });
    it("asks for nothing more when no route could fit, or the venue is not the reason", async () => {
      // No wSOL account yet: one more to open.
      const fresh = overfull(); fresh.chain.set(deriveAta(fresh.user, NATIVE_MINT, TOKEN_PROGRAM_ID), null);
      expect(reasonOf(await buy(fresh))).toBe("too_large");
      expect(asked(fresh)).toEqual([[24, undefined], [18, undefined]]);
      const long = overfull(); long.hops = () => ["Whirlpool", "Whirlpool"];
      expect(reasonOf(await buy(long))).toBe("too_large");
      expect(asked(long)).toEqual([[24, undefined], [18, undefined]]);
      // 63 steps, but more than 64 accounts.
      const wide = overfull(); wide.venue = () => 60;
      expect(reasonOf(await zapIn(wide))).toBe("too_large");
      expect(asked(wide)).toEqual([[24, undefined], [18, undefined]]);
    });
  });
  it("lets venues be chosen on chain only where there is room for a heavier one", async () => {
    const two = world(); unwrap(await zapIn(two));
    expect(two.asked.map((r) => r.dynamicSwap)).toEqual([undefined, undefined]);
    const three = world({ tokenCount: 3 }); unwrap(await zapIn(three));
    expect(three.asked.map((r) => r.dynamicSwap)).toEqual([false, false, false]);
    const pool = world(); unwrap(await zapIn(pool, { route: "pool" }));
    expect(pool.asked.map((r) => r.dynamicSwap)).toEqual([false]);
    const out = world({ tokenCount: 3 }); unwrap(await zapOut(out));
    expect(out.asked.every((r) => r.dynamicSwap === undefined && r.excludeDexes === undefined)).toBe(true);
  });
  it("uses the caller's limits", async () => {
    const w = world(); w.venue = (r) => r.maxAccounts!;
    expect(unwrap(await zapIn(w, { maxAccounts: [64, 12] })).swaps[0].leg.request.maxAccounts).toBe(12);
    expect(limits(w)).toEqual([64, 64, 12, 12]);
    expect(reasonOf(await zapIn(w, { maxAccounts: [0] }))).toBe("invalid_input");
  });
  it("goes through the pool without asking when there are too many tokens for one transaction", async () => {
    const w = world({ tokenCount: 5 }), zap = unwrap(await zapIn(w));
    expect(zap).toMatchObject({ route: "pool" });
    expect(w.asked).toHaveLength(1);
    expect(reasonOf(await zapIn(w, { route: "direct" }))).toBe("too_large");
    // The caller can insist with limits of its own.
    w.asked.length = 0; w.venue = () => 1;
    expect(reasonOf(await zapIn(w, { route: "direct", maxAccounts: [10] }))).toBe("too_large");
    expect(w.asked).toHaveLength(5);
  });
  it("goes through the pool when a token has no route, with another token as anchor", async () => {
    const w = world({ weightsBps: [6_000, 2_000, 2_000], tokenCount: 3 }); w.intercept = noRoute(w.pool.tokens[0].mint);
    const zap = unwrap(await zapIn(w));
    expect(zap.route).toBe("pool");
    expect(zap.swaps).toHaveLength(1);
    expect(zap.swaps[0].tokenIndex).not.toBe(0);
    expect(w.asked).toHaveLength(4);
    expect(reasonOf(await zapIn(w, { route: "direct" }))).toBe("no_route");
    // An anchor named by the caller is not replaced.
    expect(reasonOf(await zapIn(w, { route: "pool", anchorIndex: 0 }))).toBe("no_route");
  });
  it("tries the next anchor on the pool route", async () => {
    const w = world({ weightsBps: [2_000, 2_000, 6_000], tokenCount: 3 }); w.intercept = noRoute(w.pool.tokens[2].mint);
    expect(unwrap(await zapIn(w, { route: "pool" })).swaps[0].tokenIndex).toBe(0);
    w.intercept = () => ({ error: "No routes found" });
    expect(reasonOf(await zapIn(w))).toBe("no_route");
    expect(reasonOf(await zapIn(w, { route: "pool" }))).toBe("no_route");
  });
  it("needs no build when the pool holds the input and swaps inside", async () => {
    const w = world(); w.chain.hold(w.user, w.pool.tokens[0].mint, 10n ** 9n);
    const zap = unwrap(await zapIn(w, { inputMint: w.pool.tokens[0].mint, route: "pool" }));
    expect(w.asked).toHaveLength(0);
    expect(zap.instructions).toHaveLength(1);
  });
  it("best: the higher guaranteed result wins", async () => {
    const cheap = world({ swapFeeRate: 1 }); cheap.rate = (r) => (r.outputMint.equals(cheap.pool.tokens[0].mint) ? 0.999 : 0.9);
    expect(unwrap(await zapIn(cheap, { route: "best" })).route).toBe("pool");
    const dear = world({ swapFeeRate: 50_000 });
    expect(unwrap(await zapIn(dear, { route: "best" })).route).toBe("direct");
    dear.pool.swapsEnabled = false;
    expect(unwrap(await zapIn(dear, { route: "best" })).route).toBe("direct");
  });
  it("says that a route exists but does not fit", async () => {
    const w = world({ swapsEnabled: false }); w.venue = () => 60;
    w.intercept = (r) => (r.maxAccounts! < 24 ? { error: "No routes found" } : undefined);
    expect(reasonOf(await zapIn(w))).toBe("too_large");
    w.intercept = () => undefined;
    expect(reasonOf(await zapIn(w))).toBe("too_large");
  });
  it("spends wSOL only as told, and works for a preview without a wallet", async () => {
    const w = world(); w.chain.hold(w.user, NATIVE_MINT, 500n);
    expect(unwrap(await zapIn(w, { inputMint: NATIVE_MINT })).wrapLamports).toBe(1_000_000n);
    expect(unwrap(await zapIn(w, { inputMint: NATIVE_MINT, spendExistingWsol: 500n })).wrapLamports).toBe(999_500n);
    w.chain.set(SystemProgram.programId, { owner: key(), data: Buffer.from("system_program"), lamports: 1, executable: true, rentEpoch: 0 });
    const preview = unwrap(await zapIn(w, { user: SystemProgram.programId }));
    expect(preview.wallet).toMatchObject({ inputBalance: 0n });
    expect(preview.minimumLp).toBeGreaterThan(0n);
  });
  it("uses a lookup table of the app", async () => {
    const w = world(), table = key(), address = deriveAta(w.user, w.pool.tokens[0].mint, TOKEN_PROGRAM_ID); w.chain.set(table, lookupTable([address, deriveAta(w.user, w.pool.tokens[1].mint, TOKEN_PROGRAM_ID)]));
    const zap = unwrap(await zapIn(w, { lookupTables: [table] }));
    expect(unwrap(compileJupiterZap({ zap, blockhash: key().toBase58() })).lookupTables.map((t) => t.key.toBase58())).toContain(table.toBase58());
  });
});

describe("failures", () => {
  it("names them", async () => {
    const w = world();
    expect(reasonOf(await zapIn(w, { amountIn: 0n }))).toBe("invalid_input");
    w.intercept = () => { throw new Error("socket closed"); };
    expect(reasonOf(await zapIn(w))).toBe("build_failed");
    w.intercept = () => { throw null; };
    expect(reasonOf(await zapIn(w))).toBe("build_failed");
    w.intercept = () => ({ error: "Invalid taker" });
    expect(reasonOf(await zapIn(w))).toBe("build_failed");
    w.intercept = () => ({});
    expect(reasonOf(await zapIn(w))).toBe("build_rejected");
    expect(reasonOf(await zapOut(w))).toBe("build_rejected");
    // The refusal of one swap is not hidden behind the missing route of another.
    w.intercept = (r) => (r.outputMint.equals(w.pool.tokens[0].mint) ? { error: "No routes found" } : {});
    expect(reasonOf(await zapIn(w))).toBe("build_rejected");
  });
  it.each<[string, unknown]>([
    ["its own error", new JupiterNoRouteError()], ["a message", new Error("No routes found")], ["the body of a fetch error", Object.assign(new Error("HTTP 404"), { body: { error: "No routes found" } })],
    ["the body of an axios error", Object.assign(new Error("Request failed with status code 404"), { response: { data: { success: false, error: "No routes found", code: "jupiter_no_route" } } })],
    ["a message in the body", Object.assign(new Error("HTTP 404"), { body: { message: "Insufficient liquidity" } })],
  ])("reads a missing route from %s", async (_, error) => {
    const w = world(); w.intercept = () => { throw error; };
    expect(reasonOf(await zapIn(w))).toBe("no_route");
  });
  it("does not call an outage on the pool route a zap that does not fit", async () => {
    const w = world({ tokenCount: 5 }); w.intercept = () => { throw new Error("HTTP 429"); };
    expect(reasonOf(await zapIn(w))).toBe("build_failed");
    expect(reasonOf(await zapOut(w))).toBe("build_failed");
    w.pool.swapsEnabled = false;
    expect(reasonOf(await zapIn(w))).toBe("too_large");
  });
  it("refuses a worse result than the one shown", async () => {
    const w = world(), zap = unwrap(await zapIn(w)), out = unwrap(await zapOut(w));
    expect(reasonOf(await zapIn(w, { minimumAccepted: zap.minimumLp }))).toBe("ok");
    expect(reasonOf(await zapIn(w, { minimumAccepted: zap.minimumLp + 1n }))).toBe("price_moved");
    expect(reasonOf(await zapOut(w, { minimumAccepted: out.minimumOut + 1n }))).toBe("price_moved");
  });
  it("stops when the caller gives up", async () => {
    const w = world(), before = new AbortController(); before.abort();
    expect(reasonOf(await zapIn(w, { signal: before.signal }))).toBe("aborted");
    expect(w.asked).toHaveLength(0);
    const during = new AbortController(); w.intercept = (_, signal) => { expect(signal).toBe(during.signal); during.abort(); throw new Error("aborted"); };
    expect(reasonOf(await zapIn(w, { signal: during.signal }))).toBe("aborted");
    const late = new AbortController(), read = w.chain.getMultipleAccountsInfo.bind(w.chain); w.intercept = () => undefined;
    w.chain.getMultipleAccountsInfo = async (keys) => { late.abort(); return read(keys); };
    expect(reasonOf(await zapIn(w, { signal: late.signal, route: "best" }))).toBe("aborted");
    const last = new AbortController(); w.chain.getMultipleAccountsInfo = async (keys) => { setTimeout(() => last.abort(), 0); return read(keys); };
    expect(reasonOf(await zapIn(w, { signal: last.signal }))).toMatch(/aborted|ok/);
  });
  it("reports a chain that does not answer", async () => {
    const w = world(), client = (w.client as unknown as { pool: CofferPoolClient }).pool;
    w.chain.getMultipleAccountsInfo = () => Promise.reject(new Error("fetch failed"));
    expect(reasonOf(await zapIn(w))).toBe("rpc_failed");
    client.sync = async () => err("rpc_timeout", "Slow");
    expect(reasonOf(await zapIn(w))).toBe("rpc_failed");
    client.sync = async () => err("unknown", "Strange");
    expect(reasonOf(await zapIn(w))).toBe("rpc_failed");
  });
});

describe("quoteZapOut", () => {
  it("sells every token on Jupiter", async () => {
    const w = world(), zap = unwrap(await zapOut(w));
    expect(zap).toMatchObject({ route: "direct", burnedLp: LP });
    expect(w.asked.map((r) => r.inputMint)).toEqual(w.pool.tokens.map((t) => t.mint));
    expect(limits(w)).toEqual([24, 24]);
  });
  it("mixes with swaps inside the pool when not all fit, with the builds it already has", async () => {
    const w = world({ tokenCount: 4 }); w.venue = () => 22;
    const output = w.pool.tokens[0].mint, zap = unwrap(await zapOut(w, { outputMint: output }));
    expect(zap.route).toBe("pool");
    expect(zap.swaps.length).toBeLessThan(3);
    expect(zap.swaps.length).toBeGreaterThan(0);
    // Three for the direct try, none after it.
    expect(limits(w)).toEqual([18, 18, 18]);
    expect(zap.instructions).toHaveLength(1 + 3);
  });
  it("swaps inside the pool what Jupiter does not trade", async () => {
    const w = world({ tokenCount: 3 }); w.intercept = noRoute(w.pool.tokens[2].mint);
    const zap = unwrap(await zapOut(w, { outputMint: w.pool.tokens[0].mint }));
    expect(zap.swaps.map((s) => s.tokenIndex)).toEqual([1]);
    expect(zap.route).toBe("pool");
    expect(w.asked).toHaveLength(2);
    w.pool.tokens[2].isActive = false;
    expect(reasonOf(await zapOut(w, { outputMint: w.pool.tokens[0].mint }))).toBe("no_route");
  });
  it("asks for a smaller build when the one it has is too large for the mix", async () => {
    const w = world({ tokenCount: 3 }), output = w.pool.tokens[0].mint; w.intercept = noRoute(w.pool.tokens[2].mint); w.venue = (r) => (r.maxAccounts! > 18 ? 60 : 8);
    expect(unwrap(await zapOut(w, { outputMint: output })).swaps.map((s) => s.leg.request.maxAccounts)).toEqual([18]);
    expect(limits(w)).toEqual([24, 24, 18]);
  });
  it("learns a missing route on the way", async () => {
    const w = world({ tokenCount: 5 }), output = w.pool.tokens[0].mint; w.pool.tokens[3].actualBalance = bn(1_900_000_000); w.intercept = noRoute(w.pool.tokens[3].mint);
    const zap = unwrap(await zapOut(w, { outputMint: output }));
    expect(zap.swaps.map((s) => s.tokenIndex)).not.toContain(3);
    expect(zap.swaps).toHaveLength(2);
    expect(w.asked).toHaveLength(3);
  });
  it("needs one swap from the anchor for an output the pool does not have", async () => {
    const w = world({ tokenCount: 6 }); w.venue = () => 12;
    // With six accounts to open it does not fit; a wallet that has them is fine.
    expect(reasonOf(await zapOut(w, { route: "pool" }))).toBe("too_large");
    w.pool.tokens.forEach((t) => w.chain.hold(w.user, t.mint, 0n)); w.asked.length = 0;
    const zap = unwrap(await zapOut(w, { route: "pool" }));
    expect(zap.swaps).toHaveLength(1);
    expect(zap.instructions).toHaveLength(1 + 5 + 1);
    expect(limits(w)).toEqual([18]);
    w.asked.length = 0; w.intercept = () => ({ error: "No routes found" });
    expect(reasonOf(await zapOut(w))).toBe("no_route");
  });
  it("asks for nothing on route pool with an output of the pool", async () => {
    const w = world({ tokenCount: 3 }), zap = unwrap(await zapOut(w, { route: "pool", outputMint: w.pool.tokens[1].mint }));
    expect(w.asked).toHaveLength(0);
    expect(zap).toMatchObject({ route: "pool", swaps: [] });
    w.pool.swapsEnabled = false;
    expect(reasonOf(await zapOut(w, { route: "pool", outputMint: w.pool.tokens[1].mint }))).toBe("pool_unavailable");
  });
  it("best: compares every mix at no extra request", async () => {
    const w = world({ tokenCount: 3, swapFeeRate: 1, balances: [[10n ** 9n, 10n ** 13n], [10n ** 9n, 10n ** 13n], [10n ** 9n, 10n ** 13n]] }), output = w.pool.tokens[0].mint;
    // Jupiter pays well for token 1 and badly for token 2.
    w.rate = (r) => (r.inputMint.equals(w.pool.tokens[1].mint) ? 1.05 : 0.8); w.pool.tokens[1].actualBalance = bn(1_100_000_000);
    const zap = unwrap(await zapOut(w, { outputMint: output, route: "best" }));
    expect(zap.swaps.map((s) => s.tokenIndex)).toEqual([1]);
    expect(w.asked).toHaveLength(2);
    w.rate = () => 1.05;
    expect(unwrap(await zapOut(w, { outputMint: output, route: "best" })).route).toBe("direct");
  });
  it("best: keeps what it has when a later step fails", async () => {
    const w = world({ tokenCount: 3 }); let calls = 0;
    w.intercept = () => { if (++calls > 4) throw new Error("rate limit"); return undefined; };
    expect(unwrap(await zapOut(w, { route: "best" })).minimumOut).toBeGreaterThan(0n);
    calls = 0; w.intercept = () => { if (++calls > 3) throw new Error("rate limit"); return undefined; };
    expect(unwrap(await zapOut(w, { route: "best" })).route).toBe("direct");
  });
  it("does not fit: too large in every shape", async () => {
    const w = world({ tokenCount: 3 }); w.venue = () => 60;
    expect(reasonOf(await zapOut(w))).toBe("too_large");
    expect(reasonOf(await zapOut(w, { maxAccounts: [30, 20] }))).toBe("too_large");
    const tiny = world({ tokenCount: 2 }, undefined, { walletReserve: 1_200 });
    expect(reasonOf(await zapOut(tiny, { outputMint: tiny.pool.tokens[0].mint }))).toBe("too_large");
  });
  it("passes its options on", async () => {
    const w = world({ tokenCount: 3 }); w.chain.hold(w.user, NATIVE_MINT, 7n);
    const zap = unwrap(await zapOut(w, { outputMint: NATIVE_MINT, unwrapSol: "always", keepTokenIndices: [2], balanceGuards: false, poolSlippageHundredthsBps: 0 }));
    expect(zap).toMatchObject({ outputIsNative: true });
    expect(zap.swaps).toHaveLength(2);
    expect(zap.leftovers.map((l) => l.tokenIndex)).toEqual([2]);
    expect(reasonOf(await zapOut(w, { lpAmount: 0n, route: "pool" }))).toBe("invalid_input");
  });
});

describe("Token-2022", () => {
  const hook = key();
  /** A transfer hook without extra accounts, armed on token 0. */
  const hooked = (w: World, registry = true): void => {
    const mint = w.pool.tokens[0].mint, body = Buffer.alloc(64); hook.toBuffer().copy(body, 32);
    w.pool.tokens[0].transferHookProgram = hook;
    w.chain.mint(mint, 9, TOKEN_2022_PROGRAM_ID, [[14, body]]).set(hook, { owner: key(), data: Buffer.alloc(0), lamports: 1, executable: true, rentEpoch: 0 });
    const data = Buffer.alloc(16); Buffer.from([105, 37, 101, 197, 75, 251, 102, 26]).copy(data); data.writeUInt32LE(4, 8);
    w.chain.set(getExtraAccountMetaAddress(mint, hook), registry ? { owner: hook, data, lamports: 1, executable: false, rentEpoch: 0 } : null);
    w.pool.tokens.forEach((t) => w.chain.hold(w.pool.address, t.mint, 1n, t.tokenProgram));
  };
  const options: MockPoolOptions = { tokenPrograms: [TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID] };
  it("adds the accounts of a transfer hook to the deposit and the withdrawal", async () => {
    const w = world(options); hooked(w);
    const has = (keys: Array<{ pubkey: PublicKey }>) => keys.some((k) => k.pubkey.equals(hook));
    expect(has(unwrap(await zapIn(w)).instructions[2].keys)).toBe(true);
    expect(has(unwrap(await zapOut(w)).instructions[0].keys)).toBe(true);
    expect(reasonOf(await zapIn(w, { route: "pool" }))).toBe("token_unsupported");
  });
  it("names a hook that cannot be read or asks for too much", async () => {
    const w = world(options); hooked(w, false);
    expect(reasonOf(await zapIn(w))).toBe("rpc_failed");
    hooked(w);
    // The pool itself as a fixed extra account: the program refuses core accounts in the tail.
    const data = Buffer.alloc(16 + 35); Buffer.from([105, 37, 101, 197, 75, 251, 102, 26]).copy(data); data.writeUInt32LE(4 + 35, 8); data.writeUInt32LE(1, 12); w.pool.address.toBuffer().copy(data, 17);
    w.chain.set(getExtraAccountMetaAddress(w.pool.tokens[0].mint, hook), { owner: hook, data, lamports: 1, executable: false, rentEpoch: 0 });
    expect(reasonOf(await zapIn(w))).toBe("token_unsupported");
  });
  it("adds the memo program when the wallet asks for memos, once", async () => {
    const w = world(options); w.chain.hold(w.user, w.pool.tokens[0].mint, 3n, TOKEN_2022_PROGRAM_ID, { wantsMemo: true });
    const memos = (keys: Array<{ pubkey: PublicKey }>) => keys.filter((k) => k.pubkey.equals(MEMO_PROGRAM_ID)).length;
    expect(memos(unwrap(await zapOut(w)).instructions[0].keys)).toBe(1);
    expect(memos(unwrap(await zapIn(w)).instructions[2].keys)).toBe(0);
    expect(memos(unwrap(await zapIn(w, { route: "pool" })).instructions[1].keys)).toBe(1);
    hooked(w);
    expect(memos(unwrap(await zapOut(w)).instructions[0].keys)).toBe(1);
  });
  it("needs a resolver for a native hook of the pool", async () => {
    const native: MockPoolOptions = { hook: { accountsLen: 3 } };
    expect(reasonOf(await zapIn(world(native)))).toBe("pool_unavailable");
    expect(reasonOf(await zapIn(world(native, undefined, { resolveHookExtras: fixtureHookExtras() })))).toBe("ok");
    let calls = 0;
    const w = world(native, undefined, { resolveHookExtras: (ctx) => { if (++calls > 1) throw new Error("gone"); return fixtureHookExtras()(ctx); } });
    w.pool.tokens[0].tokenProgram = TOKEN_2022_PROGRAM_ID; w.chain.mint(w.pool.tokens[0].mint, 9, TOKEN_2022_PROGRAM_ID).hold(w.user, w.pool.tokens[0].mint, 3n, TOKEN_2022_PROGRAM_ID, { wantsMemo: true });
    expect(reasonOf(await zapOut(w))).toBe("pool_unavailable");
  });
});

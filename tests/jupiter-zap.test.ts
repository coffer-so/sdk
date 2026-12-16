/**
 * Plans and compositions of the Jupiter zaps. The main check replays the
 * instruction bytes (`helpers/zapLedger.ts`): whatever Jupiter pays between its
 * minimum and more than its quote, no earlier balance of the wallet goes down.
 */
import { AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  buildTokenBalanceGuardIx, compileJupiterZap, composeJupiterZapIn, composeJupiterZapOut, loadZapWallet, planJupiterZapIn, planJupiterZapOut, quoteExit, selectLookupTables, validateJupiterBuild, zapComputeUnitLimit, zapInImbalance,
  type JupiterZapIn, type JupiterZapInPlan, type JupiterZapOut, type JupiterZapOutPlan, type JupiterZapRequest, type JupiterZapResult, type JupiterZapSwap, type ZapWallet,
} from "../src/clients/jupiterZap";
import { hasLongRoute, jupiterSwapSteps, zapInstructionCount } from "../src/clients/jupiterZap/compile";
import { guaranteedDeposits, splitZapOut } from "../src/clients/jupiterZap/plan";
import { netOfTransferFee } from "../src/math/transferFee";
import { fixtureHookExtras } from "../src/utils/hooks";
import { deriveAta } from "../src/utils/pda";
import type { PoolInfo } from "../src/types/pool";
import { FakeChain, fakeBuild, key, lookupTable, poolTableAddresses, USDC, type FakeBuildOptions } from "./helpers/jupiterFixture";
import { bn, cfg, mockPool, type MockPoolOptions } from "./helpers/poolFixture";
import { random, ZapLedger } from "./helpers/zapLedger";

const unwrap = <T>(result: JupiterZapResult<T>): T => { if (!result.ok) throw new Error(`${result.error.reason}: ${result.error.humanMessage}`); return result.data; };
const reasonOf = (result: JupiterZapResult<unknown>): string => (result.ok ? "ok" : result.error.reason);
const ata = (owner: PublicKey, mint: PublicKey, program = TOKEN_PROGRAM_ID): PublicKey => deriveAta(owner, mint, program);
const lpAccount = (pool: PoolInfo, user: PublicKey): PublicKey => deriveAta(user, pool.lpMint, pool.lpTokenProgram!);
const feeOf = (transferFeeBasisPoints: number, maximumFee = 1n << 63n) => ({ epoch: 0n, maximumFee, transferFeeBasisPoints });
/** The same leg with the discriminator of the V1 `route` instruction. */
const asV1 = (swap: JupiterZapSwap): JupiterZapSwap => {
  const { instruction } = swap.leg, data = Buffer.from(instruction.data);
  Buffer.from("e517cb977ae3ad2a", "hex").copy(data);
  return { ...swap, leg: { ...swap.leg, instruction: new TransactionInstruction({ programId: instruction.programId, keys: instruction.keys, data }) } };
};
const LP = 100_000_000_000n;
const sum = (values: bigint[]): bigint => values.reduce((a, b) => a + b, 0n);
const names = (zap: JupiterZapIn | JupiterZapOut, part: "setup" | "instructions" | "cleanup"): string[] => zap[part].map((ix) => ix.programId.toBase58().slice(0, 4));

/** Units of token per unit of value, at the pool's own prices; tokens outside the pool are worth 1 per unit. */
const unitsPerValue = (pool: PoolInfo, mint: PublicKey): number => {
  const t = pool.tokens.find((x) => x.mint.equals(mint));
  return t ? Number(t.virtualBalance) / t.weightBps / (Number(pool.tokens[0].virtualBalance) / pool.tokens[0].weightBps) : 1;
};
type Extra = (request: JupiterZapRequest) => Partial<FakeBuildOptions>;
/** Jupiter at the pool's prices, worse by `loss`. */
const answer = (pool: PoolInfo, requests: JupiterZapRequest[], loss: (i: number) => number = () => 0.001, extra: Extra = () => ({})): JupiterZapSwap[] => requests.map((r) => {
  const { request, tokenIndex } = r, rate = unitsPerValue(pool, request.outputMint) / unitsPerValue(pool, request.inputMint);
  const program = (mint: PublicKey) => pool.tokens.find((t) => t.mint.equals(mint))?.tokenProgram ?? TOKEN_PROGRAM_ID;
  const out = BigInt(Math.floor(Number(request.amount) * rate * (1 - loss(tokenIndex))));
  return { tokenIndex, leg: unwrap(validateJupiterBuild(fakeBuild(request, { out, inputProgram: program(request.inputMint), outputProgram: program(request.outputMint), ...extra(r) }), request)) };
});
const withMint = (pool: PoolInfo, index: number, mint: PublicKey): PoolInfo => { pool.tokens[index].mint = mint; pool.tokens[index].vault = deriveAta(pool.address, mint, pool.tokens[index].tokenProgram); return pool; };

interface Case { pool: PoolInfo; user: PublicKey; chain: FakeChain }
const setup = (options: MockPoolOptions = {}, change: (pool: PoolInfo) => void = () => undefined): Case => {
  const pool = mockPool(options), user = key();
  change(pool);
  return { pool, user, chain: FakeChain.forPool(pool, user) };
};
const wallet = async ({ pool, user, chain }: Case, swaps: JupiterZapSwap[] = []): Promise<ZapWallet> => unwrap(await loadZapWallet(chain, { pool, user, swaps }));

describe("planJupiterZapIn", () => {
  it("splits by the pool's value and asks for one swap per token", () => {
    // Values 1 : 3, the second token is worth half as much per unit.
    const { pool, user } = setup({ balances: [[1_000n, 2_000n], [6_000n, 4_000n * 2n]], weightsBps: [5_000, 5_000] });
    const plan = unwrap(planJupiterZapIn({ pool, user, inputMint: USDC, amountIn: 1_000_000n, slippageBps: 50, maxAccounts: 24 }));
    const values = [1_000 / 2_000, 6_000 / 8_000];
    expect(Number(plan.allocations[0]) / 1_000_000).toBeCloseTo(values[0] / (values[0] + values[1]), 5);
    expect(sum(plan.allocations)).toBe(1_000_000n);
    expect(plan).toMatchObject({ kind: "zap_in", route: "direct", inputIndex: null, anchorIndex: null, slippageBps: 50 });
    expect(plan.requests.map((r) => [r.tokenIndex, r.request.outputMint, r.request.amount])).toEqual([[0, pool.tokens[0].mint, plan.allocations[0]], [1, pool.tokens[1].mint, plan.allocations[1]]]);
    expect(plan.requests[0].request).toMatchObject({ inputMint: USDC, taker: user, slippageBps: 50, maxAccounts: 24 });
  });
  it("keeps the part of an input the pool holds, and gives the swapped part room for its slippage", () => {
    const { pool, user } = setup(), plan = unwrap(planJupiterZapIn({ pool, user, inputMint: pool.tokens[0].mint, amountIn: 1_000_000n, slippageBps: 1_000 }));
    expect(plan.inputIndex).toBe(0);
    expect(plan.requests.map((r) => r.tokenIndex)).toEqual([1]);
    // 10 % slippage: 1 unit stays for every 1 / 0.9 swapped.
    expect(Number(plan.allocations[1]) / Number(plan.allocations[0])).toBeCloseTo(1 / 0.9, 4);
  });
  it("splits by Jupiter's real rates in the next round, so that the swaps match the pool", () => {
    const { pool, user } = setup({ tokenCount: 3 }), base = { pool, user, inputMint: USDC, amountIn: 900_000_000n, slippageBps: 50 };
    const loss = (i: number) => [0.001, 0.2, 0.05][i];
    const first = unwrap(planJupiterZapIn(base)), swaps = answer(pool, first.requests, loss);
    expect(zapInImbalance(pool, first, swaps)).toBeGreaterThan(0.05);
    const second = unwrap(planJupiterZapIn({ ...base, previous: swaps })), better = answer(pool, second.requests, loss);
    expect(second.allocations[1]).toBeGreaterThan(first.allocations[1]);
    expect(zapInImbalance(pool, second, better)).toBeLessThan(0.0001);
    expect(reasonOf(planJupiterZapIn({ ...base, previous: swaps.slice(1) }))).toBe("invalid_input");
  });
  it("splits by real rates also next to an empty slot and an input the pool holds", () => {
    const { pool, user } = setup({ balances: [[1_000_000n, 2_000_000n], [0n, 1_000_000n], [1_000_000n, 2_000_000n]] }), base = { pool, user, inputMint: pool.tokens[0].mint, amountIn: 1_000_000n, slippageBps: 50 };
    const first = unwrap(planJupiterZapIn(base)), swaps = answer(pool, first.requests, () => 0.5), second = unwrap(planJupiterZapIn({ ...base, previous: swaps }));
    expect(zapInImbalance(pool, first, swaps)).toBeGreaterThan(0.2);
    expect(Number(second.allocations[2]) / Number(second.allocations[0])).toBeCloseTo(1 / (0.5 * 0.995), 2);
    expect(second.allocations[1]).toBe(0n);
    expect(zapInImbalance(pool, unwrap(planJupiterZapIn({ ...base, route: "pool", pool: mockPool() })), [])).toBe(0);
  });
  it("counts one transfer fee per token in the real rates: the one of the deposit", () => {
    const { pool, user } = setup({}, (p) => { p.tokens[0].transferFee = feeOf(1_000); }), base = { pool, user, inputMint: USDC, amountIn: 1_000_000_000n, slippageBps: 50 };
    const swaps = answer(pool, unwrap(planJupiterZapIn(base)).requests, () => 0), plan = unwrap(planJupiterZapIn({ ...base, previous: swaps }));
    // 10 % is lost on the way into the pool, so 1 / 0.9 as much is bought; counting it twice would give 1 / 0.81.
    expect(Number(plan.allocations[0]) / Number(plan.allocations[1])).toBeCloseTo(1 / 0.9, 4);
    expect(zapInImbalance(pool, plan, answer(pool, plan.requests, () => 0))).toBeLessThan(0.0001);
  });
  it("takes the fee off the minimum of a V1 swap, where Jupiter's side of it was not measured", () => {
    const { pool, user } = setup({}, (p) => { p.tokens[0].transferFee = feeOf(269); }), plan = unwrap(planJupiterZapIn({ pool, user, inputMint: USDC, amountIn: 1_000_000n, slippageBps: 50 }));
    const swaps = answer(pool, plan.requests), [taxed, plain] = swaps.map((s) => s.leg.minOut);
    expect(guaranteedDeposits(pool, plan, swaps)).toEqual([taxed, plain]);
    expect(guaranteedDeposits(pool, plan, swaps.map(asV1))).toEqual([netOfTransferFee(feeOf(269), taxed), plain]);
  });
  it("leaves an empty slot alone, also when it is the input", () => {
    const { pool, user } = setup({ balances: [[1_000_000n, 2_000_000n], [0n, 1_000_000n], [1_000_000n, 2_000_000n]] });
    const plan = unwrap(planJupiterZapIn({ pool, user, inputMint: pool.tokens[1].mint, amountIn: 1_000n, slippageBps: 10 }));
    expect(plan.inputIndex).toBeNull();
    expect(plan.allocations[1]).toBe(0n);
    expect(plan.requests.map((r) => r.tokenIndex)).toEqual([0, 2]);
  });
  it("route pool: one swap into the token with the best market, none for an input the pool holds", () => {
    const { pool, user } = setup({ tokenCount: 4 }), base = { pool, user, inputMint: key(), amountIn: 1_000n, slippageBps: 50, route: "pool" as const };
    pool.tokens[3].weightBps *= 3;
    expect(unwrap(planJupiterZapIn(base))).toMatchObject({ anchorIndex: 3, allocations: [0n, 0n, 0n, 1_000n] });
    withMint(pool, 2, NATIVE_MINT);
    expect(unwrap(planJupiterZapIn(base)).anchorIndex).toBe(2);
    withMint(pool, 1, USDC);
    expect(unwrap(planJupiterZapIn(base)).anchorIndex).toBe(1);
    expect(unwrap(planJupiterZapIn({ ...base, anchorIndex: 0 })).anchorIndex).toBe(0);
    expect(unwrap(planJupiterZapIn({ ...base, inputMint: pool.tokens[0].mint }))).toMatchObject({ anchorIndex: 0, requests: [] });
    expect(reasonOf(planJupiterZapIn({ ...base, anchorIndex: 9 }))).toBe("invalid_input");
  });
  it.each<[string, MockPoolOptions, (pool: PoolInfo) => void, string]>([
    ["an old layout", { layoutVersion: 0 }, () => undefined, "pool_layout_outdated"],
    ["a paused pool", { poolEnabled: false }, () => undefined, "pool_disabled"],
    ["an empty pool", { lpSupply: 0n }, () => undefined, "unsupported_pool_state"],
    ["a disabled hook that pauses deposits", { hook: { flags: 0b1000_0001, disabled: true } }, () => undefined, "hook_rejected"],
    ["a paused mint", {}, (pool) => { pool.tokens[1].paused = true; }, "unsupported_token_extension"],
  ])("refuses %s before asking Jupiter", (_, options, change, code) => {
    const { pool, user } = setup(options, change), result = planJupiterZapIn({ pool, user, inputMint: USDC, amountIn: 1_000n, slippageBps: 50 });
    expect(result.ok ? "ok" : result.error.code).toBe(code);
  });
  it("route pool: refuses what only swaps inside the pool cannot do", () => {
    const base = { user: key(), inputMint: USDC, amountIn: 1_000n, slippageBps: 50, route: "pool" as const };
    const problem = (options: MockPoolOptions) => { const r = planJupiterZapIn({ ...base, pool: mockPool(options) }); return r.ok ? "ok" : r.error.code; };
    expect(problem({ swapsEnabled: false })).toBe("swaps_disabled");
    expect(problem({ hook: { flags: 0b101_0000 } })).toBe("unsupported_pool_state");
    // A slot that holds only surge fees must be joined, but the pool has none of it to sell.
    expect(problem({ balances: [[1_000n, 2_000n], [0n, 2_000n]], surge: [0n, 5n] })).toBe("unsupported_pool_state");
    expect(unwrap(planJupiterZapIn({ ...base, route: "direct", pool: mockPool({ swapsEnabled: false }) })).requests).toHaveLength(2);
  });
  it.each([[{ amountIn: 0n }, "invalid_input"], [{ amountIn: 1n << 64n }, "invalid_input"], [{ amountIn: 1n }, "amount_too_small"], [{ slippageBps: 10_000 }, "invalid_input"], [{ slippageBps: 1.5 }, "invalid_input"], [{ maxAccounts: 99 }, "invalid_input"]])("refuses %p", (change, reason) => {
    const { pool, user } = setup();
    expect(reasonOf(planJupiterZapIn({ pool, user, inputMint: USDC, amountIn: 1_000n, slippageBps: 50, ...change }))).toBe(reason);
  });
  it("refuses the pool's own LP token, a pool without prices and rates that pay nothing", () => {
    const { pool, user } = setup(), base = { pool, user, inputMint: USDC, amountIn: 1_000_000n, slippageBps: 50 };
    expect(reasonOf(planJupiterZapIn({ ...base, inputMint: pool.lpMint }))).toBe("invalid_input");
    const swaps = answer(pool, unwrap(planJupiterZapIn(base)).requests);
    pool.tokens[1].transferFee = { epoch: 0n, maximumFee: 1n << 63n, transferFeeBasisPoints: 10_000 };
    expect(reasonOf(planJupiterZapIn({ ...base, previous: swaps }))).toBe("invalid_input");
    const unpriced = mockPool(); unpriced.tokens.forEach((t) => { t.virtualBalance = bn(0); });
    expect(reasonOf(planJupiterZapIn({ ...base, pool: unpriced }))).toBe("invalid_input");
    expect(() => planJupiterZapIn({ ...base, previous: [undefined as never] })).toThrow(TypeError);
  });
});

describe("quoteExit", () => {
  it("follows the withdrawal and leaves a pool the next swap can be priced on", () => {
    const { pool } = setup({ surge: [500n, 0n], creatorOwed: [7n, 9n], withdrawFeeBps: 100 });
    Object.assign(pool.tokens[0], { maxSelloffPct: 1_000, maxSelloffPeriodLength: 3_600, selloffVbSnapshot: bn(2_000_000_000), currentSelloff: bn(10), windowStartTimestamp: bn(1_700_000_000) });
    const { burnedLp, received, withdrawFees, after } = unwrap(quoteExit({ config: cfg, pool, lpAmount: 100_000_000_000n }));
    expect(burnedLp).toBe(100_000_000_000n);
    expect(received).toEqual([99_000_049n, 99_000_000n]);
    expect(withdrawFees).toEqual([1_000_001n, 1_000_000n]);
    expect(String(after.lpTotalSupply)).toBe("900000000000");
    expect(String(after.tokens[0].actualBalance)).toBe("901000000");
    expect(String(after.tokens[0].surgeFeesOwed)).toBe("451");
    expect(String(after.surgeFeesOwed![0])).toBe("451");
    expect(Number(after.tokens[0].selloffVbSnapshot)).toBeLessThan(2_000_000_000);
    // The snapshot itself stays as it was.
    expect(String(pool.tokens[0].actualBalance)).toBe("1000000000");
  });
  it.each([[0n, "invalid_input"], [1n << 64n, "invalid_input"], [2_000_000_000_000n, "invalid_input"], [1n, "amount_too_small"]])("refuses %p LP", (lpAmount, reason) => {
    expect(reasonOf(quoteExit({ config: cfg, pool: mockPool({ balances: [[500n, 2_000n], [500n, 2_000n]] }), lpAmount }))).toBe(reason);
  });
  it("refuses a pool whose sell-off state is unknown", () => {
    const pool = mockPool(); pool.tokens[0].maxSelloffPct = 5; pool.tokens[0].selloffVbSnapshot = undefined;
    expect(reasonOf(quoteExit({ config: cfg, pool, lpAmount: 1_000_000_000n }))).toBe("pool_unavailable");
  });
  it("reads a pool without the v6.1 fields", () => {
    const pool = mockPool(); pool.surgeFeesOwed = undefined; pool.creatorFeesOwed = undefined; pool.tokens.forEach((t) => { t.surgeFeesOwed = undefined; });
    expect(String(unwrap(quoteExit({ config: cfg, pool, lpAmount: 1_000_000_000n })).after.tokens[0].surgeFeesOwed)).toBe("0");
  });
});

describe("planJupiterZapOut", () => {
  const base = (options: MockPoolOptions = { tokenCount: 3 }) => { const { pool, user } = setup(options); return { config: cfg, pool, user, lpAmount: 100_000_000_000n, outputMint: USDC, slippageBps: 50 }; };
  it("sells exactly the enforced minimum of every token", () => {
    const p = base(), plan = unwrap(planJupiterZapOut(p));
    expect(plan.received).toEqual([100_000_000n, 100_000_000n, 100_000_000n]);
    expect(plan.withdrawMinimums).toEqual([99_500_000n, 99_500_000n, 99_500_000n]);
    expect(plan.requests.map((r) => [r.tokenIndex, r.request.inputMint, r.request.outputMint, r.request.amount])).toEqual(p.pool.tokens.map((t, i) => [i, t.mint, USDC, 99_500_000n]));
    expect(plan).toMatchObject({ kind: "zap_out", route: "direct", outputIndex: null, anchorIndex: null, poolSwaps: [], burnedLp: 100_000_000_000n });
    expect(unwrap(planJupiterZapOut({ ...p, poolSlippageHundredthsBps: 0 })).withdrawMinimums).toEqual([100_000_000n, 100_000_000n, 100_000_000n]);
  });
  it("does not sell the output itself or a token to keep", () => {
    const p = base(), plan = unwrap(planJupiterZapOut({ ...p, outputMint: p.pool.tokens[1].mint, keepTokenIndices: [2] }));
    expect(plan.outputIndex).toBe(1);
    expect(plan.requests.map((r) => r.tokenIndex)).toEqual([0]);
  });
  it("route pool: swaps inside the pool one after the other, then sells what they guarantee", () => {
    const p = base(), plan = unwrap(planJupiterZapOut({ ...p, route: "pool", anchorIndex: 2 }));
    expect(plan.poolSwaps.map((s) => [s.tokenInIndex, s.tokenOutIndex, s.amountIn])).toEqual([[0, 2, 99_500_000n], [1, 2, 99_500_000n]]);
    // The second swap gets less: the first one moved the price.
    expect(plan.poolSwaps[1].quotedOut).toBeLessThan(plan.poolSwaps[0].quotedOut);
    expect(plan.requests).toHaveLength(1);
    expect(plan.requests[0].request.amount).toBe(99_500_000n + plan.poolSwaps[0].minOut + plan.poolSwaps[1].minOut);
    const mixed = unwrap(planJupiterZapOut({ ...p, route: "pool", anchorIndex: 2, poolSwapIndices: [0] }));
    expect(mixed.requests.map((r) => r.tokenIndex)).toEqual([2, 1]);
    const inPool = unwrap(planJupiterZapOut({ ...p, route: "pool", outputMint: p.pool.tokens[0].mint }));
    expect(inPool).toMatchObject({ anchorIndex: 0, requests: [], route: "pool" });
  });
  it("refuses what cannot work", () => {
    const p = base();
    expect(reasonOf(planJupiterZapOut({ ...p, outputMint: p.pool.lpMint }))).toBe("invalid_input");
    expect(reasonOf(planJupiterZapOut({ ...p, keepTokenIndices: [5] }))).toBe("invalid_input");
    expect(reasonOf(planJupiterZapOut({ ...p, slippageBps: -1 }))).toBe("invalid_input");
    expect(reasonOf(planJupiterZapOut({ ...p, poolSlippageHundredthsBps: 1_000_000 }))).toBe("invalid_input");
    expect(reasonOf(planJupiterZapOut({ ...p, poolSlippageHundredthsBps: 0.5 }))).toBe("invalid_input");
    expect(reasonOf(planJupiterZapOut({ ...p, lpAmount: 0n }))).toBe("invalid_input");
    expect(reasonOf(planJupiterZapOut({ ...p, maxAccounts: 0 }))).toBe("invalid_input");
    expect(reasonOf(planJupiterZapOut({ ...p, keepTokenIndices: [0, 1, 2] }))).toBe("amount_too_small");
    expect(reasonOf(planJupiterZapOut({ ...p, route: "pool", anchorIndex: 7 }))).toBe("invalid_input");
    expect(reasonOf(planJupiterZapOut({ ...p, route: "pool", anchorIndex: 1, keepTokenIndices: [1] }))).toBe("invalid_input");
    expect(reasonOf(planJupiterZapOut({ ...p, route: "pool", pool: { ...p.pool, swapsEnabled: false } }))).toBe("pool_unavailable");
  });
  it("refuses an output of the pool that rounds to nothing, and a pool without reserves", () => {
    const dust = setup({ balances: [[1_000n, 2_000n], [10n ** 12n, 10n ** 13n]] });
    expect(reasonOf(planJupiterZapOut({ config: cfg, pool: dust.pool, user: dust.user, lpAmount: 1_000n, outputMint: dust.pool.tokens[0].mint, slippageBps: 50, keepTokenIndices: [1] }))).toBe("amount_too_small");
    const fees = setup({ balances: [[0n, 2_000n], [0n, 2_000n]], surge: [5_000_000n, 5_000_000n] });
    expect(reasonOf(planJupiterZapOut({ config: cfg, pool: fees.pool, user: fees.user, lpAmount: LP, outputMint: USDC, slippageBps: 50, route: "pool" }))).toBe("pool_unavailable");
    expect(unwrap(planJupiterZapOut({ config: cfg, pool: fees.pool, user: fees.user, lpAmount: LP, outputMint: USDC, slippageBps: 50 })).requests).toHaveLength(2);
  });
  it("route pool: tells a swap that is too small from one the pool refuses", () => {
    const small = setup({ balances: [[1_000_000_000n, 2_000_000_000n], [1_000n, 2_000n]], swapFeeRate: 1 });
    expect(reasonOf(planJupiterZapOut({ config: cfg, pool: small.pool, user: small.user, lpAmount: 2_000_000_000n, outputMint: small.pool.tokens[0].mint, slippageBps: 0, route: "pool" }))).toBe("ok");
    const tiny = setup({ balances: [[1_000n, 2_000n], [1_000_000_000n, 2_000_000_000n]], swapFeeRate: 0 });
    expect(reasonOf(planJupiterZapOut({ config: cfg, pool: tiny.pool, user: tiny.user, lpAmount: 1_000_000_000n, outputMint: tiny.pool.tokens[0].mint, slippageBps: 0, route: "pool" }))).toBe("amount_too_small");
    const off = base({ tokenCount: 2 }); off.pool.tokens[1].isActive = false;
    expect(reasonOf(planJupiterZapOut({ ...off, outputMint: off.pool.tokens[0].mint, route: "pool" }))).toBe("pool_unavailable");
  });
});

describe("splitZapOut", () => {
  const base = (count = 4) => { const { pool, user } = setup({ tokenCount: count }); return { config: cfg, pool, user, lpAmount: 100_000_000_000n, outputMint: pool.tokens[0].mint, slippageBps: 50 }; };
  it("gives Jupiter the tokens the pool charges most for", () => {
    const p = base(); p.pool.tokens[2].actualBalance = bn(1_900_000_000);
    expect(unwrap(splitZapOut({ ...p, maxSwaps: 1 }))).toEqual({ anchorIndex: 0, poolSwapIndices: [1, 3] });
    expect(unwrap(splitZapOut({ ...p, maxSwaps: 3 })).poolSwapIndices).toEqual([]);
    expect(unwrap(splitZapOut({ ...p, maxSwaps: 0 })).poolSwapIndices).toEqual([1, 2, 3]);
    expect(unwrap(splitZapOut({ ...p, maxSwaps: 1, noRoute: [2] })).poolSwapIndices).toContain(2);
  });
  it("counts the swap of the anchor when the pool does not have the output", () => {
    const p = { ...base(), outputMint: USDC };
    withMint(p.pool, 3, NATIVE_MINT);
    const split = unwrap(splitZapOut({ ...p, maxSwaps: 2 }));
    expect(split.anchorIndex).toBe(3);
    expect(split.poolSwapIndices).toHaveLength(2);
    expect(unwrap(splitZapOut({ ...p, maxSwaps: 2, noRoute: [3] })).anchorIndex).not.toBe(3);
    expect(unwrap(splitZapOut({ ...p, maxSwaps: 1, keepTokenIndices: [3] })).anchorIndex).not.toBe(3);
    expect(reasonOf(splitZapOut({ ...p, maxSwaps: 2, noRoute: [0, 1, 2, 3] }))).toBe("no_route");
  });
  it("keeps a token the pool does not take for Jupiter", () => {
    const p = base(); p.pool.tokens[1].isActive = false;
    expect(unwrap(splitZapOut({ ...p, maxSwaps: 1 })).poolSwapIndices).toEqual([2, 3]);
    expect(reasonOf(splitZapOut({ ...p, maxSwaps: 0 }))).toBe("pool_unavailable");
    expect(reasonOf(splitZapOut({ ...p, maxSwaps: 2, noRoute: [1] }))).toBe("no_route");
    expect(reasonOf(splitZapOut({ ...p, maxSwaps: 2, lpAmount: 0n }))).toBe("invalid_input");
    expect(reasonOf(splitZapOut({ ...p, maxSwaps: 2, slippageBps: 10_000 }))).toBe("invalid_input");
  });
});

// ───────── composition ─────────

async function composeIn(c: Case, options: Partial<Parameters<typeof planJupiterZapIn>[0]> & { inputMint: PublicKey; amountIn: bigint }, compose: Partial<Parameters<typeof composeJupiterZapIn>[0]> = {}, extra?: Extra): Promise<{ plan: JupiterZapInPlan; swaps: JupiterZapSwap[]; zap: JupiterZapResult<JupiterZapIn> }> {
  const plan = unwrap(planJupiterZapIn({ pool: c.pool, user: c.user, slippageBps: 50, ...options })), swaps = answer(c.pool, plan.requests, undefined, extra);
  return { plan, swaps, zap: composeJupiterZapIn({ config: cfg, pool: c.pool, plan, swaps, wallet: await wallet(c, swaps), ...compose }) };
}
async function composeOut(c: Case, options: Partial<Parameters<typeof planJupiterZapOut>[0]> & { outputMint: PublicKey }, compose: Partial<Parameters<typeof composeJupiterZapOut>[0]> = {}, extra?: Extra): Promise<{ plan: JupiterZapOutPlan; swaps: JupiterZapSwap[]; zap: JupiterZapResult<JupiterZapOut> }> {
  const plan = unwrap(planJupiterZapOut({ config: cfg, pool: c.pool, user: c.user, lpAmount: 100_000_000_000n, slippageBps: 50, ...options })), swaps = answer(c.pool, plan.requests, undefined, extra);
  return { plan, swaps, zap: composeJupiterZapOut({ config: cfg, pool: c.pool, plan, swaps, wallet: await wallet(c, swaps), ...compose }) };
}

describe("composeJupiterZapIn", () => {
  it("deposits only what the swaps guarantee", async () => {
    const c = setup({ tokenCount: 2 }); c.chain.mint(USDC).hold(c.user, USDC, 5_000_000n).hold(c.user, c.pool.tokens[0].mint, 777n);
    const { plan, swaps, zap: result } = await composeIn(c, { inputMint: USDC, amountIn: 4_000_000n }), zap = unwrap(result);
    expect(zap.depositCeilings).toEqual(swaps.map((s) => s.leg.minOut));
    expect(zap.minimumLp).toBe((zap.estimatedLp * 995n) / 1000n);
    expect(names(zap, "setup")).toEqual(["ATok", "ATok"]);
    expect(zap.instructions.map((ix) => ix.programId)).toEqual([swaps[0].leg.instruction.programId, swaps[1].leg.instruction.programId, cfg.programs.cofferPool]);
    // Earlier balances: 1_000_000 USDC that are not part of the zap, and 777 of the first token.
    expect(zap.balanceFloors.filter((f) => f.guarded).map((f) => [f.mint.toBase58(), f.before, f.minimum])).toEqual([[c.pool.tokens[0].mint.toBase58(), 777n, 777n], [USDC.toBase58(), 5_000_000n, 1_000_000n]]);
    expect(zap.cleanup).toEqual([buildTokenBalanceGuardIx(ata(c.user, c.pool.tokens[0].mint), 777n), buildTokenBalanceGuardIx(ata(c.user, USDC), 1_000_000n)]);
    expect(zap.wallet).toEqual({ inputMint: USDC, inputAmount: 4_000_000n, inputBalance: 5_000_000n, requiredLamports: zap.rentLamports, lamports: 10_000_000_000n });
    expect(zap).toMatchObject({ kind: "zap_in", route: "direct", amountIn: 4_000_000n, allocations: plan.allocations, wrapLamports: 0n, hasDynamicSwap: false, suggestedComputeUnitPrice: 4831n, quotedAt: 1_700_000_000, heapFrameBytes: 262_144 });
    expect(zap.createdAccounts.map((a) => a.mint)).toEqual([c.pool.lpMint, c.pool.tokens[1].mint]);
    // Classic account 165 bytes; the LP mint here is Token-2022 without extensions: 170 bytes.
    expect(zap.rentLamports).toBe(2_039_280n + 2_074_080n);
    expect(zap.leftovers.map((l) => [l.tokenIndex, l.expected > l.minimum, l.asNative])).toEqual([[0, true, false], [1, true, false]]);
  });
  it("reports the highest price suggestion and the clock it was priced at", async () => {
    const c = setup(); c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n);
    const zap = unwrap((await composeIn(c, { inputMint: USDC, amountIn: 4_000_000n }, { nowSeconds: 1_700_000_050 }, ({ tokenIndex }) => ({ unitPrice: [7n, 9n][tokenIndex] }))).zap);
    expect(zap).toMatchObject({ suggestedComputeUnitPrice: 9n, quotedAt: 1_700_000_050 });
    const { plan, swaps } = await composeIn(c, { inputMint: USDC, amountIn: 4_000_000n }), quiet = swaps.map((s) => ({ ...s, leg: { ...s.leg, computeUnitPriceMicroLamports: null } }));
    expect(unwrap(composeJupiterZapIn({ config: cfg, pool: { ...c.pool, chainTimestamp: undefined }, plan, swaps: quiet, wallet: await wallet(c, quiet) }))).toMatchObject({ suggestedComputeUnitPrice: null, quotedAt: 0 });
  });
  it("never asks for less than one LP unit", async () => {
    const c = setup({ balances: [[1_000n, 1_000_000n], [1_000n, 1_000_000n]], lpSupply: 1_000n, swapFeeRate: 0 }); c.chain.hold(c.user, c.pool.tokens[0].mint, 100n);
    const zap = unwrap((await composeIn(c, { inputMint: c.pool.tokens[0].mint, amountIn: 4n, route: "pool" }, { poolSlippageHundredthsBps: 900_000 })).zap);
    expect(zap).toMatchObject({ estimatedLp: 1n, minimumLp: 1n });
  });
  it("wraps SOL into a temporary account and gives the rest back", async () => {
    const c = setup(), { zap: result } = await composeIn(c, { inputMint: NATIVE_MINT, amountIn: 1_000_000_000n }, {}, undefined), zap = unwrap(result);
    expect(names(zap, "setup")).toEqual(["ATok", "ATok", "ATok", "ATok", "1111", "Toke"]);
    // `Create`, not `CreateIdempotent`: the account that is closed at the end must be the one opened here.
    expect(zap.setup[3].data).toHaveLength(0);
    expect(names(zap, "cleanup")).toEqual(["Toke"]);
    expect(zap).toMatchObject({ wrapLamports: 1_000_000_000n, rentLamports: 2n * 2_039_280n + 2_074_080n });
    expect(zap.wallet).toMatchObject({ inputBalance: 10_000_000_000n, requiredLamports: 1_000_000_000n + 3n * 2_039_280n + 2_074_080n });
    expect(zap.balanceFloors.some((f) => f.mint.equals(NATIVE_MINT))).toBe(false);
  });
  it("leaves an existing wSOL account and its balance alone, unless the caller spends from it", async () => {
    const c = setup(); c.chain.hold(c.user, NATIVE_MINT, 300n);
    const zap = unwrap((await composeIn(c, { inputMint: NATIVE_MINT, amountIn: 1_000_000n })).zap);
    expect(zap.wrapLamports).toBe(1_000_000n);
    expect(names(zap, "cleanup")).toEqual(["L2TE"]);
    expect(zap.balanceFloors.find((f) => f.mint.equals(NATIVE_MINT))).toMatchObject({ before: 300n, minimum: 300n, guarded: true });
    const spending = unwrap((await composeIn(c, { inputMint: NATIVE_MINT, amountIn: 1_000_000n }, { spendExistingWsol: 100n })).zap);
    expect(spending.wrapLamports).toBe(999_900n);
    expect(spending.wallet.inputBalance).toBe(10_000_000_100n);
    expect(spending.balanceFloors.find((f) => f.mint.equals(NATIVE_MINT))).toMatchObject({ minimum: 200n });
    const all = unwrap((await composeIn(c, { inputMint: NATIVE_MINT, amountIn: 300n }, { spendExistingWsol: 300n })).zap);
    expect(names(all, "setup")).toEqual(["ATok", "ATok", "ATok"]);
    for (const spendExistingWsol of [301n, -1n]) expect(reasonOf((await composeIn(c, { inputMint: NATIVE_MINT, amountIn: 1_000n }, { spendExistingWsol })).zap)).toBe("invalid_input");
    expect(reasonOf((await composeIn(c, { inputMint: NATIVE_MINT, amountIn: 200n }, { spendExistingWsol: 250n })).zap)).toBe("invalid_input");
    c.chain.mint(USDC);
    expect(reasonOf((await composeIn(c, { inputMint: USDC, amountIn: 1_000n }, { spendExistingWsol: 1n })).zap)).toBe("invalid_input");
  });
  it("returns the wSOL that stays behind as SOL when the pool holds SOL", async () => {
    const c = setup({}, (pool) => withMint(pool, 0, NATIVE_MINT)); c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n);
    const zap = unwrap((await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n })).zap);
    expect(zap.leftovers[0]).toMatchObject({ asNative: true, tokenIndex: 0 });
    expect(names(zap, "cleanup")).toEqual(["Toke"]);
    // The temporary account needs rent up front but does not cost it.
    expect(zap.wallet.requiredLamports - zap.rentLamports).toBe(2_039_280n);
  });
  it("route pool: one instruction for swaps and deposit", async () => {
    const c = setup({ tokenCount: 4, lpTokenProgram: TOKEN_PROGRAM_ID }); c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n);
    const { swaps, zap: result } = await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n, route: "pool", anchorIndex: 1 }), zap = unwrap(result);
    expect(zap.instructions).toHaveLength(2);
    expect(zap.depositCeilings).toEqual([0n, swaps[0].leg.minOut, 0n, 0n]);
    expect(zap.heapFrameBytes).toBe(65_536);
    expect(zap.leftovers.every((l) => l.minimum === 0n)).toBe(true);
    expect(zap.leftovers.find((l) => l.tokenIndex === 1)!.expected).toBeGreaterThan(0n);
    const own = unwrap((await composeIn(c, { inputMint: c.pool.tokens[2].mint, amountIn: 10_000_000n, route: "pool" })).zap);
    expect(own.instructions).toHaveLength(1);
    expect(own.suggestedComputeUnitPrice).toBeNull();
    const atZero = unwrap((await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n, route: "pool", anchorIndex: 1 }, { poolSlippageHundredthsBps: 999_999 })).zap);
    expect(atZero.minimumLp).toBeGreaterThan(0n);
  });
  it("asks for no extra heap when every token is a classic one", async () => {
    const c = setup({ lpTokenProgram: TOKEN_PROGRAM_ID }); c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n);
    expect(unwrap((await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n })).zap).heapFrameBytes).toBeNull();
    const extraAccounts = [{ pubkey: key(), isSigner: false, isWritable: false }], zap = unwrap((await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n }, { extraAccounts })).zap);
    expect(zap.heapFrameBytes).toBe(262_144);
    expect(zap.instructions[2].keys[zap.instructions[2].keys.length - 1].pubkey).toEqual(extraAccounts[0].pubkey);
  });
  it.each([["1 %", feeOf(100)], ["2.69 %", feeOf(269)], ["a capped fee", feeOf(269, 1_000n)]])("deposits the whole net minimum of a token with a transfer fee: %s", async (_, fee) => {
    const c = setup({ tokenPrograms: [TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID] }, (pool) => { pool.tokens[0].transferFee = fee; }); c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n);
    const { plan, swaps, zap: result } = await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n }), zap = unwrap(result), minimums = swaps.map((s) => s.leg.minOut);
    expect(zap.depositCeilings).toEqual(minimums);
    expect(zap.leftovers.map((l) => l.expected)).toEqual(swaps.map((s, i) => s.leg.quotedOut - zap.depositAmounts[i]));
    // The deposit is a second transfer: the pool is credited the net amount, and the LP is priced on that.
    const untaxed = { ...c.pool, tokens: c.pool.tokens.map((t) => ({ ...t, transferFee: null })) };
    const free = unwrap(composeJupiterZapIn({ config: cfg, pool: untaxed, plan, swaps, wallet: await wallet(c, swaps) }));
    expect(zap.estimatedLp).toBeLessThan(free.estimatedLp);
    const net = netOfTransferFee(fee, minimums[0]);
    expect(Number(zap.estimatedLp) / Number(free.estimatedLp)).toBeCloseTo(Number(net) / Number(minimums[0]), 4);
    // Jupiter pays its minimum and nothing more: the deposit can still pay.
    const ledger = new ZapLedger(c.user, c.pool, (minimum) => minimum).set(ata(c.user, USDC), 10_000_000n).run(zap);
    expect(ledger.balance(ata(c.user, c.pool.tokens[0].mint, TOKEN_2022_PROGRAM_ID))).toBe(minimums[0] - zap.depositAmounts[0]);
    expect(ledger.balance(lpAccount(c.pool, c.user))).toBe(zap.estimatedLp);
  });
  it("route pool: spends the whole net minimum of an anchor with a transfer fee", async () => {
    const c = setup({ tokenCount: 3, tokenPrograms: [TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID] }, (pool) => { pool.tokens[0].transferFee = feeOf(269); }); c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n);
    const { swaps, zap: result } = await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n, route: "pool", anchorIndex: 0 }), zap = unwrap(result), { minOut, quotedOut } = swaps[0].leg;
    expect(zap.depositCeilings).toEqual([minOut, 0n, 0n]);
    const atMinimum = new ZapLedger(c.user, c.pool, (minimum) => minimum).set(ata(c.user, USDC), 10_000_000n).run(zap), atQuote = new ZapLedger(c.user, c.pool, (__, quoted) => quoted).set(ata(c.user, USDC), 10_000_000n).run(zap);
    const anchor = ata(c.user, c.pool.tokens[0].mint, TOKEN_2022_PROGRAM_ID);
    expect(atMinimum.balance(lpAccount(c.pool, c.user))).toBe(zap.estimatedLp);
    expect(atQuote.balance(anchor) - atMinimum.balance(anchor)).toBe(quotedOut - minOut);
    expect(zap.leftovers.find((l) => l.tokenIndex === 0)!.expected).toBe(atQuote.balance(anchor));
  });
  it("opens accounts the route needs on the way and protects their balance", async () => {
    const c = setup(), via = key(), held = key(); c.chain.mint(USDC).mint(via).mint(held).hold(c.user, USDC, 10_000_000n).hold(c.user, held, 55n);
    const zap = unwrap((await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n }, {}, ({ tokenIndex }) => ({ viaMints: tokenIndex === 0 ? [via, held] : [] }))).zap);
    expect(zap.createdAccounts.map((a) => a.mint.toBase58())).toContain(via.toBase58());
    expect(zap.balanceFloors.find((f) => f.mint.equals(held))).toMatchObject({ before: 55n, minimum: 55n, guarded: true });
    const open = unwrap((await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n }, { balanceGuards: false }, ({ tokenIndex }) => ({ viaMints: tokenIndex === 0 ? [held] : [] }))).zap);
    expect(open.cleanup).toHaveLength(0);
    expect(open.balanceFloors.some((f) => f.guarded)).toBe(false);
  });
  it("still previews without a balance, and does not open the input account", async () => {
    const c = setup(); c.chain.mint(USDC);
    const zap = unwrap((await composeIn(c, { inputMint: USDC, amountIn: 1_000_000n })).zap);
    expect(zap.wallet).toMatchObject({ inputBalance: 0n, inputAmount: 1_000_000n });
    expect(zap.createdAccounts.some((a) => a.mint.equals(USDC))).toBe(false);
    expect(zap.balanceFloors.every((f) => f.minimum >= 0n)).toBe(true);
  });
  it("refuses swaps that do not answer the plan", async () => {
    const c = setup(); c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n);
    const { plan, swaps } = await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n }), state = await wallet(c, swaps), base = { config: cfg, pool: c.pool, plan, swaps, wallet: state };
    const compose = (change: Partial<typeof base>) => { const r = composeJupiterZapIn({ ...base, ...change }); return r.ok ? "ok" : `${r.error.reason}: ${r.error.humanMessage}`; };
    expect(compose({})).toBe("ok");
    expect(compose({ swaps: swaps.slice(1) })).toMatch(/do not answer/);
    expect(compose({ swaps: [swaps[1], swaps[0]] })).toMatch(/do not answer/);
    for (const change of [{ amount: 1n }, { inputMint: key() }, { outputMint: key() }, { taker: key() }, { slippageBps: 51 }]) {
      expect(compose({ swaps: [{ ...swaps[0], leg: { ...swaps[0].leg, request: { ...swaps[0].leg.request, ...change } } }, swaps[1]] })).toMatch(/do not answer/);
    }
    expect(compose({ swaps: [{ ...swaps[0], leg: { ...swaps[0].leg, minOut: swaps[0].leg.quotedOut } }, swaps[1]] })).toMatch(/^build_rejected: .*minimum/);
    expect(compose({ plan: { ...plan, pool: key() } })).toMatch(/another pool/);
    expect(compose({ plan: { ...plan, user: key() } })).toMatch(/wallet changed/);
    expect(compose({ wallet: await wallet(c) })).toMatch(/other swaps/);
    expect(compose({ pool: { ...c.pool, poolEnabled: false } })).toMatch(/^pool_unavailable/);
    for (const poolSlippageHundredthsBps of [-1, 1_000_000, 0.5]) expect(reasonOf(composeJupiterZapIn({ ...base, poolSlippageHundredthsBps }))).toBe("invalid_input");
  });
  it("explains an amount the pool rounds away", async () => {
    const c = setup({ lpSupply: 1_000n }); c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n);
    expect(reasonOf((await composeIn(c, { inputMint: USDC, amountIn: 1_000n })).zap)).toBe("amount_too_small");
    expect(reasonOf((await composeIn(c, { inputMint: USDC, amountIn: 1_000n, route: "pool" })).zap)).toBe("amount_too_small");
    // 0.04 % of rounding against a tolerance of 0.0001 %.
    const coarse = setup({ lpSupply: 1_000_000n }); coarse.chain.mint(USDC).hold(coarse.user, USDC, 10_000_000n);
    for (const route of ["pool", "direct"] as const) {
      const { zap } = await composeIn(coarse, { inputMint: USDC, amountIn: 5_300_000n, route }, { poolSlippageHundredthsBps: 1 });
      expect(zap.ok ? "ok" : [zap.error.reason, zap.error.code]).toEqual(["amount_too_small", "deposit_rounding_loss"]);
    }
  });
  it("needs the resolver of a native hook, and turns a builder's error into a result", async () => {
    const c = setup({ hook: { accountsLen: 3 } }); c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n);
    expect(reasonOf((await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n })).zap)).toBe("pool_unavailable");
    const zap = unwrap((await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n }, { resolveHookExtras: fixtureHookExtras() })).zap);
    expect(zap.instructions[2].keys.some((k) => k.pubkey.equals(c.pool.hook!.program))).toBe(true);
    const broken = (await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n }, { resolveHookExtras: fixtureHookExtras(true) })).zap;
    expect(broken.ok ? "" : String(broken.error.cause)).toMatch(/slice length/);
    const strange = (await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n }, { resolveHookExtras: () => { throw "text"; } })).zap;
    expect(strange.ok ? "" : strange.error).toMatchObject({ reason: "pool_unavailable", cause: "text" });
  });
});

describe("composeJupiterZapOut", () => {
  const held = (options: MockPoolOptions = { tokenCount: 3 }, change?: (pool: PoolInfo) => void): Case => { const c = setup(options, change); c.chain.hold(c.user, c.pool.lpMint, 150_000_000_000n, c.pool.lpTokenProgram); return c; };
  it("withdraws, then sells exactly the minimums", async () => {
    const c = held(); c.chain.mint(USDC).hold(c.user, USDC, 900n);
    const { plan, swaps, zap: result } = await composeOut(c, { outputMint: USDC }), zap = unwrap(result);
    expect(zap.instructions.map((ix) => ix.programId)).toEqual([cfg.programs.cofferPool, ...swaps.map((s) => s.leg.instruction.programId)]);
    expect(zap.minimumOut).toBe(sum(swaps.map((s) => s.leg.minOut)));
    expect(zap.estimatedOut).toBe(sum(swaps.map((s) => s.leg.quotedOut)));
    expect(zap.leftovers.map((l) => [l.minimum, l.expected])).toEqual(plan.received.map((r, i) => [0n, r - plan.withdrawMinimums[i]]));
    expect(zap).toMatchObject({ kind: "zap_out", route: "direct", outputIsNative: false, lpAmount: 100_000_000_000n, burnedLp: 100_000_000_000n, withdrawMinimums: plan.withdrawMinimums });
    expect(zap.wallet).toMatchObject({ inputMint: c.pool.lpMint, inputAmount: 100_000_000_000n, inputBalance: 150_000_000_000n });
    expect(zap.balanceFloors.find((f) => f.mint.equals(USDC))).toMatchObject({ before: 900n, minimum: 900n + zap.minimumOut, guarded: true });
    expect(zap.balanceFloors.find((f) => f.mint.equals(c.pool.lpMint))).toMatchObject({ minimum: 50_000_000_000n, guarded: false });
  });
  it("leaves nothing behind at zero tolerance", async () => {
    const c = held(); c.chain.mint(USDC);
    expect(unwrap((await composeOut(c, { outputMint: USDC, poolSlippageHundredthsBps: 0 })).zap).leftovers).toEqual([]);
  });
  it("pays SOL as SOL, and as wSOL only where the wallet keeps some", async () => {
    const c = held(), result = async (unwrapSol?: "auto" | "always" | "never") => unwrap((await composeOut(c, { outputMint: NATIVE_MINT }, { unwrapSol })).zap);
    const fresh = await result();
    expect(fresh.outputIsNative).toBe(true);
    expect(names(fresh, "cleanup")).toEqual(["Toke"]);
    expect(fresh.rentLamports).toBe(3n * 2_039_280n);
    const kept = await result("never");
    expect(kept.outputIsNative).toBe(false);
    expect(kept.cleanup).toHaveLength(0);
    expect(kept.rentLamports).toBe(4n * 2_039_280n);
    c.chain.hold(c.user, NATIVE_MINT, 0n);
    expect((await result()).outputIsNative).toBe(true);
    c.chain.hold(c.user, NATIVE_MINT, 5n);
    expect((await result()).outputIsNative).toBe(false);
    const closed = await result("always");
    expect(closed.outputIsNative).toBe(true);
    // The check runs before the account is closed.
    expect(names(closed, "cleanup")).toEqual(["L2TE", "Toke"]);
    expect(closed.balanceFloors.some((f) => f.mint.equals(NATIVE_MINT))).toBe(false);
    c.chain.hold(c.user, NATIVE_MINT, 0n, TOKEN_PROGRAM_ID, { closeAuthority: key() });
    expect((await result("always")).outputIsNative).toBe(false);
  });
  it("counts the pool's own slot and swaps inside the pool", async () => {
    const c = held({ tokenCount: 3, swapFeeRate: 100 }), output = c.pool.tokens[0].mint;
    const direct = unwrap((await composeOut(c, { outputMint: output })).zap);
    expect(direct.minimumOut).toBe(99_500_000n + sum(direct.swaps.map((s) => s.leg.minOut)));
    expect(direct.leftovers.map((l) => l.tokenIndex)).toEqual([1, 2]);
    const { plan, zap: result } = await composeOut(c, { outputMint: output, route: "pool" }), inPool = unwrap(result);
    expect(inPool.instructions).toHaveLength(3);
    expect(inPool.minimumOut).toBe(99_500_000n + sum(plan.poolSwaps.map((s) => s.minOut)));
    expect(inPool.estimatedOut).toBe(100_000_000n + sum(plan.poolSwaps.map((s) => s.quotedOut)));
    c.chain.mint(USDC);
    const chained = unwrap((await composeOut(c, { outputMint: USDC, route: "pool", anchorIndex: 1, poolSwapIndices: [0] })).zap);
    expect(chained.route).toBe("pool");
    expect(chained.swaps.map((s) => s.tokenIndex)).toEqual([1, 2]);
    expect(chained.leftovers.find((l) => l.tokenIndex === 1)).toMatchObject({ minimum: 0n });
  });
  it("keeps a token unsold when asked", async () => {
    const c = held(); c.chain.mint(USDC);
    const zap = unwrap((await composeOut(c, { outputMint: USDC, keepTokenIndices: [1] })).zap);
    expect(zap.swaps.map((s) => s.tokenIndex)).toEqual([0, 2]);
    expect(zap.leftovers[1]).toMatchObject({ tokenIndex: 1, minimum: 99_500_000n, expected: 100_000_000n });
  });
  it("shows Jupiter's net output of a token with a transfer fee as it is", async () => {
    const c = held(), output = key(), fee = Buffer.alloc(108);
    // Both schedules: 1 %, no maximum.
    for (const at of [72, 90]) { fee.writeBigUInt64LE((1n << 64n) - 1n, at + 8); fee.writeUInt16LE(100, at + 16); }
    c.chain.mint(output, 6, TOKEN_2022_PROGRAM_ID, [[1, fee]]);
    const { swaps, zap } = await composeOut(c, { outputMint: output }, {}, () => ({ outputProgram: TOKEN_2022_PROGRAM_ID }));
    expect((await wallet(c, swaps)).mints.get(output.toBase58())!.transferFee).toMatchObject({ transferFeeBasisPoints: 100 });
    expect(unwrap(zap).minimumOut).toBe(sum(swaps.map((s) => s.leg.minOut)));
    expect(unwrap(zap).estimatedOut).toBe(sum(swaps.map((s) => s.leg.quotedOut)));
  });
  it("still takes the fee off what the pool itself pays", async () => {
    const c = held({ tokenCount: 3 }), free = (await composeOut(c, { outputMint: c.pool.tokens[0].mint })).plan;
    c.pool.tokens[0].transferFee = feeOf(100);
    const { plan, swaps, zap } = await composeOut(c, { outputMint: c.pool.tokens[0].mint });
    expect(plan.received).toEqual([netOfTransferFee(feeOf(100), free.received[0]), ...free.received.slice(1)]);
    expect(unwrap(zap).minimumOut).toBe(plan.withdrawMinimums[0] + sum(swaps.map((s) => s.leg.minOut)));
    expect(unwrap(zap).estimatedOut).toBe(plan.received[0] + sum(swaps.map((s) => s.leg.quotedOut)));
  });
  it("uses the hook accounts of each pool instruction", async () => {
    const c = held({ tokenCount: 2, hook: { accountsLen: 3 } }), ops: string[] = [];
    const zap = unwrap((await composeOut(c, { outputMint: c.pool.tokens[0].mint, route: "pool" }, { resolveHookExtras: (ctx) => { ops.push(ctx.op); return fixtureHookExtras()(ctx); } })).zap);
    expect(zap.instructions).toHaveLength(2);
    expect(ops.sort()).toEqual(["remove", "swap"]);
  });
  it("refuses a paused pool, a foreign plan and a plan without a sale", async () => {
    const c = held(); c.chain.mint(USDC);
    const { plan, swaps } = await composeOut(c, { outputMint: USDC }), base = { config: cfg, pool: c.pool, plan, swaps, wallet: await wallet(c, swaps) };
    expect(reasonOf(composeJupiterZapOut({ ...base, pool: { ...c.pool, poolEnabled: false } }))).toBe("pool_unavailable");
    expect(reasonOf(composeJupiterZapOut({ ...base, plan: { ...plan, pool: key() } }))).toBe("invalid_input");
    expect(reasonOf(composeJupiterZapOut({ ...base, plan: { ...plan, requests: [] }, swaps: [] }))).toBe("invalid_input");
  });
});

describe("no earlier balance is ever spent", () => {
  const check = (zap: JupiterZapIn | JupiterZapOut, ledger: ZapLedger, before: Map<string, bigint>, spent: Map<string, bigint>): void => {
    for (const [account, amount] of before) if (ledger.tokens.has(account)) expect(ledger.tokens.get(account)!).toBeGreaterThanOrEqual(amount - (spent.get(account) ?? 0n));
    for (const floor of zap.balanceFloors) expect(ledger.balance(floor.account)).toBeGreaterThanOrEqual(floor.minimum);
  };
  /** A pool of 2 to 5 tokens with random depth, weights and fees, sometimes with SOL or tokens with a transfer fee in it. */
  const randomCase = (r: ReturnType<typeof random>): Case => {
    const n = r.int(2, 5), weights = Array.from({ length: n }, () => r.int(10, 90)), total = weights.reduce((a, b) => a + b, 0), weightsBps = weights.map((w) => Math.floor((w * 10_000) / total));
    weightsBps[0] += 10_000 - weightsBps.reduce((a, b) => a + b, 0);
    const balances = Array.from({ length: n }, (): [bigint, bigint] => { const actual = r.big(10n ** 9n, 10n ** 13n); return [actual, actual * BigInt(r.int(2, 9))]; });
    return setup({ tokenCount: n, weightsBps, balances, lpSupply: r.big(10n ** 11n, 10n ** 14n), swapFeeRate: r.int(0, 10_000), depositFeeBps: r.int(0, 50), withdrawFeeBps: r.int(0, 50), surge: balances.map(() => (r.next() < 0.3 ? r.big(1n, 10n ** 7n) : 0n)) }, (pool) => {
      if (r.next() < 0.4) withMint(pool, r.int(0, n - 1), NATIVE_MINT);
      for (const t of pool.tokens) if (!t.mint.equals(NATIVE_MINT) && r.next() < 0.3) t.transferFee = feeOf(r.int(1, 500), r.next() < 0.3 ? r.big(1n, 10n ** 6n) : undefined);
    });
  };
  const fill = (c: Case, r: ReturnType<typeof random>, mints: PublicKey[]): Map<string, bigint> => {
    const before = new Map<string, bigint>();
    for (const mint of mints) if (r.next() < 0.6) { const amount = r.big(0n, 10n ** 9n); c.chain.hold(c.user, mint, amount); before.set(ata(c.user, mint).toBase58(), amount); }
    return before;
  };
  const payout = (r: ReturnType<typeof random>) => (minimum: bigint, quoted: bigint): bigint => { const x = r.next(); return x < 0.4 ? minimum : x < 0.7 ? quoted : r.big(minimum, (quoted * 103n) / 100n); };

  it("zap in: 300 random pools, inputs and payouts", async () => {
    let composed = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = random(seed), c = randomCase(r), kind = r.int(0, 2), inputMint = kind === 0 ? USDC : kind === 1 ? NATIVE_MINT : c.pool.tokens[0].mint, isSol = inputMint.equals(NATIVE_MINT);
      c.chain.mint(USDC);
      const before = fill(c, r, [...c.pool.tokens.map((t) => t.mint), USDC, NATIVE_MINT].filter((m, i, all) => all.findIndex((x) => x.equals(m)) === i));
      const amountIn = r.big(10n ** 5n, 10n ** 9n), input = ata(c.user, inputMint).toBase58();
      if (!isSol) { const held = amountIn + r.big(0n, 1_000n); c.chain.hold(c.user, inputMint, held); before.set(input, held); }
      const planned = planJupiterZapIn({ pool: c.pool, user: c.user, inputMint, amountIn, slippageBps: r.int(1, 500), route: r.next() < 0.4 ? "pool" : "direct" });
      if (!planned.ok) continue;
      const swaps = answer(c.pool, planned.data.requests, () => r.next() * 0.02), result = composeJupiterZapIn({ config: cfg, pool: c.pool, plan: planned.data, swaps, wallet: await wallet(c, swaps) });
      if (!result.ok) { expect(result.error.reason).toBe("amount_too_small"); continue; }
      composed++;
      const zap = result.data, ledger = new ZapLedger(c.user, c.pool, payout(r));
      before.forEach((amount, account) => ledger.tokens.set(account, amount));
      ledger.run(zap);
      check(zap, ledger, before, new Map(isSol ? [] : [[input, amountIn]]));
      expect(ledger.balance(lpAccount(c.pool, c.user))).toBe(zap.estimatedLp);
      // SOL only pays what it should: the input, rent of accounts that stay, and it gets the temporary account back.
      expect(ledger.lamports).toBeGreaterThanOrEqual(10_000_000_000n - zap.wrapLamports - BigInt(zap.createdAccounts.length) * 2_039_280n);
    }
    expect(composed).toBeGreaterThan(250);
  });

  it("zap out: 300 random pools, outputs and payouts", async () => {
    let composed = 0;
    for (let seed = 1_001; seed <= 1_300; seed++) {
      const r = random(seed), c = randomCase(r), kind = r.int(0, 2), outputMint = kind === 0 ? USDC : kind === 1 ? NATIVE_MINT : c.pool.tokens[0].mint;
      c.chain.mint(USDC);
      const before = fill(c, r, [...c.pool.tokens.map((t) => t.mint), USDC, NATIVE_MINT].filter((m, i, all) => all.findIndex((x) => x.equals(m)) === i));
      const supply = BigInt(c.pool.lpTotalSupply.toString()), lpAmount = r.big(supply / 10_000n, supply / 4n), lp = lpAccount(c.pool, c.user);
      c.chain.hold(c.user, c.pool.lpMint, lpAmount + 500n, c.pool.lpTokenProgram); before.set(lp.toBase58(), lpAmount + 500n);
      const planned = planJupiterZapOut({ config: cfg, pool: c.pool, user: c.user, lpAmount, outputMint, slippageBps: r.int(1, 500), ...(r.next() < 0.3 ? { poolSlippageHundredthsBps: 0 } : {}), ...(r.next() < 0.5 ? { route: "pool" as const, poolSwapIndices: c.pool.tokens.map((_, i) => i).filter(() => r.next() < 0.6) } : {}) });
      if (!planned.ok) continue;
      const swaps = answer(c.pool, planned.data.requests, () => r.next() * 0.02), result = composeJupiterZapOut({ config: cfg, pool: c.pool, plan: planned.data, swaps, wallet: await wallet(c, swaps) });
      const zap = unwrap(result), ledger = new ZapLedger(c.user, c.pool, payout(r));
      composed++;
      before.forEach((amount, account) => ledger.tokens.set(account, amount));
      ledger.run(zap);
      check(zap, ledger, before, new Map([[lp.toBase58(), zap.burnedLp]]));
      if (!zap.outputIsNative) expect(ledger.balance(ata(c.user, outputMint)) - (before.get(ata(c.user, outputMint).toBase58()) ?? 0n)).toBeGreaterThanOrEqual(zap.minimumOut);
      else expect(ledger.lamports).toBeGreaterThanOrEqual(10_000_000_000n + zap.minimumOut - BigInt(zap.createdAccounts.length) * 2_039_280n);
    }
    expect(composed).toBeGreaterThan(250);
  });

  it("fails as a whole when Jupiter pays below its minimum, when the pool moved, or when a balance is missing at the end", async () => {
    const c = setup(); c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n).hold(c.user, c.pool.tokens[0].mint, 400n);
    const zap = unwrap((await composeIn(c, { inputMint: USDC, amountIn: 9_000_000n })).zap);
    const ledger = (pool: PoolInfo, pay: (minimum: bigint) => bigint) => new ZapLedger(c.user, pool, pay).set(ata(c.user, USDC), 10_000_000n).set(ata(c.user, c.pool.tokens[0].mint), 400n);
    expect(ledger(c.pool, (m) => m).run(zap).log).toEqual(["open", "open", "jupiter", "jupiter", "add", "guard", "guard"]);
    expect(() => ledger(c.pool, (m) => m - 1n).run(zap)).toThrow(/SlippageToleranceExceeded/);
    const moved = { ...c.pool, tokens: c.pool.tokens.map((t, i) => ({ ...t, actualBalance: bn(i === 0 ? 1_100_000_000 : 1_000_000_000) })) };
    expect(() => ledger(moved, (m) => m).run(zap)).toThrow(/InsufficientLpOut/);
    const poorer = ledger(c.pool, (m) => m); poorer.set(ata(c.user, c.pool.tokens[0].mint), 399n);
    expect(() => poorer.run(zap)).toThrow(/AssertionFailed/);
    // The temporary wSOL account must be the one opened here.
    const sol = unwrap((await composeIn(c, { inputMint: NATIVE_MINT, amountIn: 1_000_000n })).zap), race = ledger(c.pool, (m) => m).set(ata(c.user, NATIVE_MINT), 70n);
    expect(() => race.run(sol)).toThrow(/already exists/);
  });
});

describe("buildTokenBalanceGuardIx", () => {
  it("encodes the Lighthouse amount check", () => {
    const account = key(), ix = buildTokenBalanceGuardIx(account, 0x0102n);
    expect(ix.data.toString("hex")).toBe("090002020100000000000004");
    expect(ix.keys).toEqual([{ pubkey: account, isSigner: false, isWritable: false }]);
    expect(() => buildTokenBalanceGuardIx(account, -1n)).toThrow(/u64/);
    expect(() => buildTokenBalanceGuardIx(account, 1n << 64n)).toThrow(/u64/);
  });
});

describe("loadZapWallet", () => {
  it("reads balances, mints, rent and the active lookup tables in one request", async () => {
    const table = key(), closing = key(), broken = key(), gone = key(), c = setup({ tokenPrograms: [TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID] }, (pool) => { pool.lookupTable = key(); });
    const plan = unwrap(planJupiterZapIn({ pool: c.pool, user: c.user, inputMint: USDC, amountIn: 10_000_000n, slippageBps: 50 })), swaps = answer(c.pool, plan.requests, undefined, () => ({ tables: [table, closing, broken, gone] }));
    // Transfer fee, pausable and transfer hook make the account of the first token larger.
    c.chain.mint(USDC).mint(c.pool.tokens[0].mint, 8, TOKEN_2022_PROGRAM_ID, [[1, Buffer.alloc(108)], [26, Buffer.alloc(33)], [14, Buffer.alloc(64)]]).hold(c.user, USDC, 42n).set(c.pool.lookupTable, lookupTable(poolTableAddresses(c.pool)));
    c.chain.set(table, lookupTable([key()])).set(closing, lookupTable([key()], 5n)).set(broken, { ...lookupTable([]), data: Buffer.alloc(3) });
    const app = key(); c.chain.set(app, lookupTable([key(), key()]));
    const state = unwrap(await loadZapWallet(c.chain, { pool: c.pool, user: c.user, swaps, lookupTables: [app] }));
    expect(c.chain.reads).toBe(1);
    expect(state.lamports).toBe(10_000_000_000n);
    expect(state.accounts.get(ata(c.user, USDC).toBase58())).toMatchObject({ exists: true, amount: 42n, canClose: true, rentLamports: 2_039_280n });
    expect(state.mints.get(c.pool.tokens[0].mint.toBase58())).toMatchObject({ decimals: 8, transferFee: { transferFeeBasisPoints: 0 }, accountRentLamports: BigInt((165 + 1 + 4 + 12 + 4 + 5 + 128) * 6_960) });
    expect(state.lookupTables.map((t) => t.key)).toEqual([c.pool.lookupTable, app, table]);
  });
  it("splits more than 100 accounts into two requests", async () => {
    const c = setup(), tables = Array.from({ length: 95 }, key);
    c.chain.mint(USDC); tables.forEach((t) => c.chain.set(t, lookupTable([key()])));
    expect(unwrap(await loadZapWallet(c.chain, { pool: c.pool, user: c.user, swaps: [], lookupTables: tables })).lookupTables).toHaveLength(95);
    expect(c.chain.reads).toBe(2);
  });
  it.each<[string, Parameters<FakeChain["hold"]>[4]]>([["frozen", { state: 2 }], ["not initialized", { state: 0 }], ["owned by somebody else", { holder: key() }]])("refuses an account that is %s", async (_, options) => {
    const c = setup(); c.chain.hold(c.user, c.pool.tokens[1].mint, 5n, TOKEN_PROGRAM_ID, options);
    expect(reasonOf(await loadZapWallet(c.chain, { pool: c.pool, user: c.user, swaps: [] }))).toBe("account_ineligible");
  });
  it("refuses a mint it cannot read and reports a failed request", async () => {
    const c = setup(); c.chain.set(c.pool.tokens[0].mint, null);
    expect(reasonOf(await loadZapWallet(c.chain, { pool: c.pool, user: c.user, swaps: [] }))).toBe("token_unsupported");
    c.chain.set(c.pool.tokens[0].mint, { ...lookupTable([]), owner: TOKEN_PROGRAM_ID, data: Buffer.alloc(82) });
    expect(reasonOf(await loadZapWallet(c.chain, { pool: c.pool, user: c.user, swaps: [] }))).toBe("token_unsupported");
    expect(reasonOf(await loadZapWallet({ getMultipleAccountsInfo: () => Promise.reject(new Error("down")) }, { pool: c.pool, user: c.user, swaps: [] }))).toBe("rpc_failed");
    expect(reasonOf(await loadZapWallet({ getMultipleAccountsInfo: () => Promise.resolve([]) }, { pool: c.pool, user: c.user, swaps: [] }))).toBe("token_unsupported");
  });
  it("treats lamports at an unopened address as no account, and skips empty slots", async () => {
    const c = setup({ balances: [[1_000n, 2_000n], [0n, 2_000n], [1_000n, 2_000n]] }), account = ata(c.user, c.pool.tokens[0].mint);
    c.chain.set(account, { owner: SystemProgram.programId, data: Buffer.alloc(0), lamports: 5, executable: false, rentEpoch: 0 }).set(c.user, null).set(c.pool.tokens[1].mint, null);
    c.pool.lpTokenProgram = undefined; c.pool.chainEpoch = undefined; c.chain.mint(c.pool.lpMint, 9);
    const state = unwrap(await loadZapWallet(c.chain, { pool: c.pool, user: c.user, swaps: [] }));
    expect(state.accounts.get(account.toBase58())).toMatchObject({ exists: false, amount: 0n });
    expect(state.accounts.size).toBe(3);
    expect(state.lamports).toBe(0n);
  });
});

describe("compileJupiterZap", () => {
  const blockhash = key().toBase58();
  /** Addresses of a route that all sit in its table, as Jupiter's do. */
  async function zapIn(count: number, venue: number, options: { table?: boolean; tokenPrograms?: PublicKey[]; route?: "direct" | "pool" } = {}): Promise<{ zap: JupiterZapIn; c: Case }> {
    const { table = true } = options, c = setup({ tokenCount: count, tokenPrograms: options.tokenPrograms }, (pool) => { if (table) pool.lookupTable = key(); });
    c.chain.mint(USDC).hold(c.user, USDC, 10_000_000n);
    return { c, zap: unwrap((await composeIn(c, { inputMint: USDC, amountIn: 10_000_000n, route: options.route }, {}, () => {
      const venueAccounts = Array.from({ length: venue }, key), tableKey = key(); c.chain.set(tableKey, lookupTable(venueAccounts));
      return { venueAccounts, tables: [tableKey] };
    })).zap) };
  }
  it("makes one unsigned transaction with one compute limit, one price and the heap frame", async () => {
    const { zap, c } = await zapIn(2, 8), compiled = unwrap(compileJupiterZap({ zap, blockhash, computeUnitLimit: 300_000, computeUnitPriceMicroLamports: 5 })), { message } = compiled.transaction;
    expect(message.header.numRequiredSignatures).toBe(1);
    expect(message.staticAccountKeys[0]).toEqual(c.user);
    expect(compiled.transaction.serialize()).toHaveLength(compiled.wireBytes);
    expect(compiled.transaction.signatures.every((s) => s.every((b) => b === 0))).toBe(true);
    const budget = message.compiledInstructions.filter((ix) => message.staticAccountKeys[ix.programIdIndex].equals(ComputeBudgetProgram.programId)).map((ix) => ix.data[0]);
    expect(budget).toEqual([2, 3, 1]);
    expect(compiled).toMatchObject({ computeUnitLimit: 300_000, remainingBytes: 1232 - compiled.wireBytes });
    expect(compiled.lookupTables).toHaveLength(3);
    const plain = unwrap(compileJupiterZap({ zap: { ...zap, heapFrameBytes: null }, blockhash }));
    expect(plain.transaction.message.compiledInstructions).toHaveLength(message.compiledInstructions.length - 2);
    expect(plain.computeUnitLimit).toBe(1_400_000);
  });
  it("fits two and three tokens on the direct route, more on the pool route, and needs a table for a large pool", async () => {
    const size = async (...args: Parameters<typeof zapIn>) => reasonOf(compileJupiterZap({ zap: (await zapIn(...args)).zap, blockhash, computeUnitPriceMicroLamports: 1 }));
    expect(await size(2, 14)).toBe("ok");
    expect(await size(3, 8)).toBe("ok");
    expect(await size(4, 8)).toBe("too_large");
    expect(await size(4, 14, { route: "pool" })).toBe("ok");
    const token2022 = Array(6).fill(TOKEN_2022_PROGRAM_ID);
    expect(await size(6, 14, { route: "pool", tokenPrograms: token2022 })).toBe("ok");
    expect(await size(6, 14, { route: "pool", tokenPrograms: token2022, table: false })).toBe("too_large");
  });
  it("keeps room for the wallet and counts accounts", async () => {
    const { zap } = await zapIn(2, 8), { wireBytes } = unwrap(compileJupiterZap({ zap, blockhash }));
    expect(reasonOf(compileJupiterZap({ zap, blockhash, walletReserve: 1232 - wireBytes }))).toBe("ok");
    const full = compileJupiterZap({ zap, blockhash, walletReserve: 1233 - wireBytes });
    expect(full.ok ? "" : full.error.humanMessage).toBe(`This zap does not fit in one transaction (${wireBytes} of ${wireBytes - 1} bytes)`);
    const wide = compileJupiterZap({ zap: (await zapIn(2, 24)).zap, blockhash, walletReserve: 0 });
    expect(wide.ok ? "" : wide.error.humanMessage).toMatch(/of 64 accounts/);
  });
  it("counts inner instructions: a first-time wallet cannot open every account of a large pool at once", async () => {
    // Measured on mainnet: 40 instructions for a 9-token pool when only the LP and the wSOL account are new, and "MaxInstructionTraceLengthExceeded" when all are.
    const c = setup({ tokenCount: 9, lpTokenProgram: TOKEN_PROGRAM_ID }, (pool) => { withMint(pool, 1, NATIVE_MINT); pool.lookupTable = key(); });
    const first = unwrap((await composeIn(c, { inputMint: NATIVE_MINT, amountIn: 1_000_000_000n, route: "pool" })).zap), refused = compileJupiterZap({ zap: first, blockhash });
    expect(refused.ok ? "" : refused.error.humanMessage).toBe("This zap does not fit in one transaction (82 of 64 steps)");
    c.pool.tokens.forEach((t, i) => { if (i !== 1) c.chain.hold(c.user, t.mint, 0n); });
    const later = unwrap((await composeIn(c, { inputMint: NATIVE_MINT, amountIn: 1_000_000_000n, route: "pool" })).zap);
    expect(zapInstructionCount(later)).toBe(40);
    expect(reasonOf(compileJupiterZap({ zap: later, blockhash }))).toBe("ok");
    c.chain.hold(c.user, c.pool.lpMint, 10n ** 12n);
    // Nine in-pool swaps less the output: 35 measured on the same pool.
    expect(zapInstructionCount(unwrap((await composeOut(c, { outputMint: c.pool.tokens[0].mint, route: "pool" })).zap))).toBe(35 + 5 + 1);
  });
  it("counts the steps of a Jupiter swap as measured on mainnet", () => {
    const steps = (...labels: string[]) => jupiterSwapSteps({ hops: labels.map((label) => ({ label })) as never });
    // Simulated top-level and inner instructions of the Jupiter program, 2026-12-16.
    expect(steps("Scorch")).toBe(6);
    expect(steps("GoonFi V2", "Raydium CLMM")).toBe(8);
    expect(steps("Raydium CLMM", "Raydium", "Whirlpool")).toBe(11);
    expect(steps("Meteora DLMM")).toBe(7);
    // A route that cannot be read still has one hop.
    expect(steps()).toBe(5);
    expect(jupiterSwapSteps({ hops: [{ label: "Whirlpool" }, { label: "Meteora DLMM" }] as never }, 4)).toBe(11);
  });
  it("refuses the first SOL deposit into USBIG through Scorch, and takes it through Whirlpool", async () => {
    // R05, mainnet: 65 steps with Scorch fail with MaxInstructionTraceLengthExceeded, 64 with Whirlpool pass. The wallet has wSOL and opens 7 accounts.
    const c = setup({ tokenCount: 6, tokenPrograms: Array(6).fill(TOKEN_2022_PROGRAM_ID) }, (pool) => { pool.lookupTable = key(); });
    c.chain.hold(c.user, NATIVE_MINT, 5n);
    const zap = unwrap((await composeIn(c, { inputMint: NATIVE_MINT, amountIn: 1_000_000_000n, route: "pool" })).zap);
    const through = (...labels: string[]): JupiterZapIn => ({ ...zap, swaps: zap.swaps.map((swap) => ({ ...swap, leg: { ...swap.leg, hops: labels.map((label) => ({ ...swap.leg.hops[0], label })) } })) });
    expect(zap.createdAccounts).toHaveLength(7);
    const compile = (labels: string[], price = 1) => compileJupiterZap({ zap: through(...labels), blockhash, computeUnitPriceMicroLamports: price, walletReserve: 0 });
    const scorch = compile(["Scorch"]);
    expect(scorch.ok ? "" : scorch.error.humanMessage).toBe("This zap does not fit in one transaction (65 of 64 steps)");
    expect(unwrap(compile(["Whirlpool"])).steps).toBe(64);
    // Compute limit, price and heap frame are instructions too.
    expect(unwrap(compile(["Whirlpool"], 0)).steps).toBe(63);
    expect(unwrap(compile(["Scorch"], 0)).steps).toBe(64);
    expect([hasLongRoute(through("Whirlpool")), hasLongRoute(through("Scorch")), hasLongRoute(through("Whirlpool", "Raydium"))]).toEqual([false, true, true]);
  });
  it("refuses a second signer, a second compute budget and bad numbers", async () => {
    const { zap } = await zapIn(2, 4), signer = { ...zap, cleanup: [SystemProgram.transfer({ fromPubkey: key(), toPubkey: key(), lamports: 1 })] };
    expect(reasonOf(compileJupiterZap({ zap: signer, blockhash }))).toBe("build_rejected");
    expect(reasonOf(compileJupiterZap({ zap: { ...zap, setup: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1 })] }, blockhash }))).toBe("invalid_input");
    for (const change of [{ computeUnitLimit: 0 }, { computeUnitLimit: 1_400_001 }, { computeUnitLimit: 1.5 }, { walletReserve: -1 }, { walletReserve: 1232 }, { walletReserve: 0.5 }, { computeUnitPriceMicroLamports: -1 }, { computeUnitPriceMicroLamports: 1n << 64n }]) {
      expect(reasonOf(compileJupiterZap({ zap, blockhash, ...change }))).toBe("invalid_input");
    }
  });
  it("uses only tables that save bytes", () => {
    const payer = key(), [a, b, c, d] = [key(), key(), key(), key()], program = key();
    const table = (...addresses: PublicKey[]) => new AddressLookupTableAccount({ key: key(), state: { deactivationSlot: (1n << 64n) - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses } });
    const instruction = { programId: program, data: Buffer.alloc(0), keys: [a, b, c, d, payer].map((pubkey) => ({ pubkey, isSigner: pubkey === payer, isWritable: false })) } as any;
    const one = table(a), two = table(a, b), three = table(b, c, d), useless = table(payer, program);
    expect(selectLookupTables(payer, [instruction], [one, two, three, useless])).toEqual([three]);
    expect(selectLookupTables(payer, [instruction], [two, table(c, d)])).toHaveLength(2);
    expect(selectLookupTables(payer, [instruction], [])).toEqual([]);
  });
  it("adds room to the measured compute units", () => {
    expect(zapComputeUnitLimit({ hasDynamicSwap: false }, 200_001)).toBe(240_002);
    expect(zapComputeUnitLimit({ hasDynamicSwap: true }, 200_000)).toBe(300_000);
    expect(zapComputeUnitLimit({ hasDynamicSwap: true }, 1_300_000)).toBe(1_400_000);
    for (const units of [0, NaN, undefined as never]) expect(zapComputeUnitLimit({ hasDynamicSwap: false }, units)).toBe(1_400_000);
  });
});

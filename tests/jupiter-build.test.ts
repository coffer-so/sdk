/** `validateJupiterBuild` against recorded mainnet replies and against every way a reply can lie. */
import { readFileSync } from "fs";
import { join } from "path";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { JUPITER_PROGRAM_ID, jupiterBuildQuery, validateJupiterBuild, zapForbiddenAccounts, type JupiterBuildRequest, type JupiterSwapLeg } from "../src/clients/jupiterZap";
import * as zaps from "../src/clients/jupiterZap";
import { creditedOut, swapLegProblem } from "../src/clients/jupiterZap/build";
import * as root from "../src";
import { deriveAta } from "../src/utils/pda";
import { fakeBuild, key, U64_MAX, USDC } from "./helpers/jupiterFixture";
import { mockPool } from "./helpers/poolFixture";

const fixture = (name: string): any => JSON.parse(readFileSync(join(__dirname, "fixtures/jupiter", `${name}.json`), "utf8"));
const requestOf = (reply: any, taker: string): JupiterBuildRequest => ({ inputMint: new PublicKey(reply.inputMint), outputMint: new PublicKey(reply.outputMint), amount: BigInt(reply.inAmount), taker: new PublicKey(taker), slippageBps: reply.slippageBps });
/** A V1 `/swap-instructions` capture in the shape of a `/build` reply. */
const asBuild = (v1: any): any => {
  const { addressLookupTableAddresses, ...rest } = v1, threshold = (BigInt(v1.outAmount) * BigInt(10_000 - v1.slippageBps)) / 10_000n;
  return { ...rest, swapMode: "ExactIn", otherAmountThreshold: threshold.toString(), routePlan: [], addressesByLookupTableAddress: Object.fromEntries(addressLookupTableAddresses.map((a: string) => [a, []])) };
};
const passed = (result: ReturnType<typeof validateJupiterBuild>): JupiterSwapLeg => { if (!result.ok) throw new Error(result.error.humanMessage); return result.data; };
const reasonOf = (result: ReturnType<typeof validateJupiterBuild>): string => (result.ok ? "ok" : `${result.error.reason}: ${result.error.humanMessage}`);

describe("creditedOut", () => {
  const fee = { epoch: 0n, maximumFee: 1n << 63n, transferFeeBasisPoints: 269 };
  const legOf = (name: string): JupiterSwapLeg => {
    const capture = fixture(name), reply = name.startsWith("v1") ? asBuild(capture) : capture;
    return passed(validateJupiterBuild(reply, requestOf(reply, capture.taker ?? (name === "route-v2" ? SystemProgram.programId.toBase58() : capture.swapInstruction.accounts[0].pubkey))));
  };
  it.each(["route-v2", "token-2022-output", "shared-accounts-route-v2"])("%s: the amounts are already net of the transfer fee", (name) => {
    const leg = legOf(name);
    expect(creditedOut(leg, leg.minOut, fee)).toBe(leg.minOut);
    expect(creditedOut(leg, leg.quotedOut, fee)).toBe(leg.quotedOut);
  });
  it.each(["v1-route", "v1-shared-accounts-route"])("%s: not measured, so the fee comes off", (name) => {
    const leg = legOf(name);
    expect(creditedOut(leg, leg.minOut, fee)).toBe(leg.minOut - (leg.minOut * 269n + 9_999n) / 10_000n);
    expect(creditedOut(leg, leg.minOut, null)).toBe(leg.minOut);
  });
});

describe("recorded replies", () => {
  it("route_v2: SOL to USDC with two parallel steps", () => {
    const reply = fixture("route-v2"), taker = SystemProgram.programId.toBase58(), leg = passed(validateJupiterBuild(reply, requestOf(reply, taker)));
    expect(leg.quotedOut).toBe(5_528_805n);
    // Jupiter's threshold is 5501161, rounded up; the guaranteed amount is the lower bound.
    expect(leg.minOut).toBe(5_501_160n);
    expect(leg.inputAccount).toEqual(deriveAta(new PublicKey(taker), leg.request.inputMint, TOKEN_PROGRAM_ID));
    expect(leg.outputAccount).toEqual(deriveAta(new PublicKey(taker), USDC, TOKEN_PROGRAM_ID));
    expect(leg.tokenAccounts.map((a) => a.mint.toBase58())).toEqual([reply.inputMint, reply.outputMint]);
    expect(leg.lookupTableAddresses.map(String)).toEqual(Object.keys(reply.addressesByLookupTableAddress));
    expect(leg.hops).toHaveLength(2);
    expect(leg.hops[0]).toMatchObject({ label: "Whirlpool", bps: 2974, inAmount: 29_740_000n, outAmount: 1_644_385n });
    expect(leg).toMatchObject({ hasDynamicSwap: false, computeUnitPriceMicroLamports: 4831n, inputTokenProgram: TOKEN_PROGRAM_ID, outputTokenProgram: TOKEN_PROGRAM_ID });
    expect(leg.priceImpactPct).toBeCloseTo(0.0000154813, 9);
    expect(leg.instruction.keys).toHaveLength(38);
  });
  it("shared_accounts_route_v2: three steps", () => {
    const reply = fixture("shared-accounts-route-v2"), leg = passed(validateJupiterBuild(reply, requestOf(reply, reply.taker)));
    expect(leg).toMatchObject({ quotedOut: 5_002_901n, minOut: 4_977_886n, priceImpactPct: 0 });
    expect(leg.hops.map((h) => h.label)).toContain("Deriverse");
  });
  it("finds the Token-2022 account of the output", () => {
    const reply = fixture("token-2022-output"), leg = passed(validateJupiterBuild(reply, requestOf(reply, reply.swapInstruction.accounts[0].pubkey)));
    expect(leg.outputTokenProgram).toEqual(TOKEN_2022_PROGRAM_ID);
    expect(leg.inputTokenProgram).toEqual(TOKEN_PROGRAM_ID);
  });
  it.each(["v1-route", "v1-shared-accounts-route"])("%s: the older layouts", (name) => {
    const capture = fixture(name), leg = passed(validateJupiterBuild(asBuild(capture), requestOf(capture, capture.taker)));
    expect(leg).toMatchObject({ quotedOut: 295_772n, minOut: 294_293n, priceImpactPct: null, hops: [] });
    // A compute limit next to the price is ignored.
    expect(leg.computeUnitPriceMicroLamports).toBeGreaterThan(0n);
  });
  it("refuses a platform fee in the V1 layouts", () => {
    const capture = fixture("v1-route"), data = Buffer.from(capture.swapInstruction.data, "base64");
    data[data.length - 1] = 5;
    capture.swapInstruction.data = data.toString("base64");
    expect(reasonOf(validateJupiterBuild(asBuild(capture), requestOf(capture, capture.taker)))).toMatch(/platform fee/);
    capture.swapInstruction.data = Buffer.concat([data.subarray(0, 8), data.subarray(-19)]).toString("base64");
    expect(reasonOf(validateJupiterBuild(asBuild(capture), requestOf(capture, capture.taker)))).toMatch(/too short/);
  });
});

describe("a reply that is not what was asked for", () => {
  const request: JupiterBuildRequest = { inputMint: USDC, outputMint: key(), amount: 1_000_000n, taker: key(), slippageBps: 50 };
  const good = (): any => fakeBuild(request, { out: 2_000_000n });
  const check = (change: (reply: any) => void): string => { const reply = good(); change(reply); return reasonOf(validateJupiterBuild(reply, request)); };
  const swap = (change: (data: Buffer, accounts: any[]) => void) => (reply: any): void => {
    const data = Buffer.from(reply.swapInstruction.data, "base64"); change(data, reply.swapInstruction.accounts); reply.swapInstruction.data = data.toString("base64");
  };
  const other = key().toBase58();

  it("passes unchanged", () => { expect(check(() => undefined)).toBe("ok"); });

  it.each<[string, (reply: any) => void, RegExp]>([
    ["another mode", (r) => { r.swapMode = "ExactOut"; }, /exact-input/],
    ["a v1 transaction", (r) => { r.transactionVersion = 1; }, /transaction version/],
    ["another input token", (r) => { r.inputMint = other; }, /other tokens/],
    ["another output token", (r) => { r.outputMint = other; }, /other tokens/],
    ["another amount", (r) => { r.inAmount = "999999"; }, /another amount/],
    ["an amount that is no number", (r) => { r.outAmount = 2_000_000; }, /outAmount is not an amount/],
    ["an amount above u64", (r) => { r.outAmount = (U64_MAX + 1n).toString(); }, /above u64/],
    ["a minimum above the quote", (r) => { r.otherAmountThreshold = "2000001"; }, /minimum is above/],
    ["a cleanup", (r) => { r.cleanupInstruction = r.setupInstructions[0]; }, /not requested/],
    ["a tip", (r) => { r.tipInstruction = r.setupInstructions[0]; }, /not requested/],
    ["other instructions", (r) => { r.otherInstructions = [r.setupInstructions[0]]; }, /not requested/],
    ["other instructions that are no list", (r) => { r.otherInstructions = {}; }, /not a list/],
    ["no instruction", (r) => { r.swapInstruction = null; }, /not an instruction/],
    ["invalid base64", (r) => { r.swapInstruction.data = "****"; }, /invalid data/],
    ["an invalid address", (r) => { r.swapInstruction.programId = "nope"; }, /not an address/],
    ["a missing address", (r) => { r.swapInstruction.programId = 7; }, /not an address/],
    ["an account without flags", (r) => { delete r.swapInstruction.accounts[3].isSigner; }, /invalid account/],
    ["lookup tables that are no object", (r) => { r.addressesByLookupTableAddress = ["x"]; }, /not an object/],
    ["another program", (r) => { r.swapInstruction.programId = other; }, /does not call the Jupiter program/],
    ["an unknown instruction", swap((d) => { d[0] ^= 1; }), /not an exact-input instruction/],
    ["a short instruction", (r) => { r.swapInstruction.data = Buffer.from(r.swapInstruction.data, "base64").subarray(0, 30).toString("base64"); }, /too short/],
    ["too few accounts", (r) => { r.swapInstruction.accounts.length = 9; }, /too few accounts/],
    ["another input in the bytes", swap((d) => { d.writeBigUInt64LE(1_000_001n, 8); }), /spends another amount/],
    ["another quote in the bytes", swap((d) => { d.writeBigUInt64LE(1n, 16); }), /another quote/],
    ["another slippage in the bytes", swap((d) => { d.writeUInt16LE(5_000, 24); }), /another slippage/],
    ["a platform fee", swap((d) => { d.writeUInt16LE(1, 26); }), /platform fee/],
    ["a positive slippage fee", swap((d) => { d.writeUInt16LE(1, 28); }), /platform fee/],
    ["shifted accounts", swap((_, a) => { a[9].pubkey = other; }), /unknown account layout/],
    ["another wallet", swap((_, a) => { a[0].pubkey = other; }), /not authorised by the wallet/],
    ["no signature of the wallet", swap((_, a) => { a[0].isSigner = false; }), /not authorised by the wallet/],
    ["a second signer", swap((_, a) => { a.push({ pubkey: other, isSigner: true, isWritable: false }); }), /another signature/],
    ["another source", swap((_, a) => { a[1].pubkey = other; }), /does not spend from the wallet/],
    ["a read-only source", swap((_, a) => { a[1].isWritable = false; }), /does not spend from the wallet/],
    ["another destination", swap((_, a) => { a[2].pubkey = other; }), /does not pay to the wallet/],
    ["a read-only destination", swap((_, a) => { a[2].isWritable = false; }), /does not pay to the wallet/],
    ["an explicit other destination", swap((_, a) => { a[7].pubkey = other; }), /pays to another account/],
    ["another input mint in the accounts", swap((_, a) => { a[3].pubkey = other; }), /another input token/],
    ["another output mint in the accounts", swap((_, a) => { a[4].pubkey = other; }), /another output token/],
    ["another input token program", swap((_, a) => { a[5].pubkey = TOKEN_2022_PROGRAM_ID.toBase58(); }), /another token program/],
    ["another output token program", swap((_, a) => { a[6].pubkey = TOKEN_2022_PROGRAM_ID.toBase58(); }), /another token program/],
    ["a setup that calls another program", (r) => { r.setupInstructions[0].programId = other; }, /something else than opening/],
    ["a setup with another instruction", (r) => { r.setupInstructions[0].data = Buffer.from([2]).toString("base64"); }, /something else than opening/],
    ["a setup with another account count", (r) => { r.setupInstructions[0].accounts.pop(); }, /something else than opening/],
    ["a setup paid by somebody else", (r) => { r.setupInstructions[0].accounts[0].pubkey = other; }, /for somebody else/],
    ["a setup for somebody else", (r) => { r.setupInstructions[0].accounts[2].pubkey = other; }, /for somebody else/],
    ["a setup with a second signer", (r) => { r.setupInstructions[0].accounts[3].isSigner = true; }, /for somebody else/],
    ["a setup without the System program", (r) => { r.setupInstructions[0].accounts[4].pubkey = other; }, /unknown program/],
    ["a setup under an unknown token program", (r) => { r.setupInstructions[0].accounts[5].pubkey = other; }, /unknown program/],
    ["a setup at another address", (r) => { r.setupInstructions[0].accounts[1].pubkey = other; }, /another address/],
    ["a compute budget of another program", (r) => { r.computeBudgetInstructions[0].programId = other; }, /calls another program/],
  ])("refuses %s", (_, change, text) => {
    const reason = check(change);
    expect(reason).toMatch(/^build_rejected: The Jupiter route was refused/);
    expect(reason).toMatch(text);
  });

  it("accepts the wallet's own account as explicit destination, and the wallet as a signer twice", () => {
    expect(check(swap((_, a) => { a[7].pubkey = a[2].pubkey; a.push({ ...a[0] }); }))).toBe("ok");
  });
  it("accepts an empty or numeric `Create` in the setup, no price and no lists at all", () => {
    expect(check((r) => { r.setupInstructions[0].data = ""; })).toBe("ok");
    const reply = good();
    delete reply.computeBudgetInstructions; delete reply.setupInstructions; delete reply.otherInstructions; delete reply.routePlan; delete reply.addressesByLookupTableAddress; delete reply.transactionVersion;
    reply.priceImpactPct = 0.25;
    expect(passed(validateJupiterBuild(reply, request))).toMatchObject({ computeUnitPriceMicroLamports: null, tokenAccounts: [], hops: [], lookupTableAddresses: [], priceImpactPct: 0.25 });
  });
  it("takes the lower of Jupiter's threshold and its own bound", () => {
    const reply = good(); reply.otherAmountThreshold = "1500000";
    expect(passed(validateJupiterBuild(reply, request)).minOut).toBe(1_500_000n);
  });
  it("refuses a swap that guarantees nothing", () => {
    expect(reasonOf(validateJupiterBuild(fakeBuild(request, { out: 1n }), request))).toMatch(/^amount_too_small/);
    expect(reasonOf(validateJupiterBuild(fakeBuild(request, { out: 0n }), request))).toMatch(/^amount_too_small/);
  });
  it.each([null, [], "text", 7])("refuses %p as a reply", (reply) => { expect(reasonOf(validateJupiterBuild(reply, request))).toMatch(/^build_rejected/); });

  it("tells a missing route from a failure", () => {
    for (const error of ["No routes found", "Insufficient liquidity", "Could not find any route", "The token X is not tradable"]) expect(reasonOf(validateJupiterBuild({ error }, request))).toMatch(/^no_route/);
    expect(reasonOf(validateJupiterBuild({ error: "Invalid taker" }, request))).toMatch(/^build_failed/);
  });

  it("refuses a route through the pool, in the instruction or in the plan", () => {
    const pool = mockPool(), forbidden = zapForbiddenAccounts(pool);
    expect(forbidden).toEqual([pool.address, pool.lpMint, pool.tokens[0].vault, pool.tokens[1].vault]);
    for (const account of forbidden) expect(reasonOf(validateJupiterBuild(fakeBuild(request, { out: 5_000n, venueAccounts: [account] }), request, { forbidden }))).toMatch(/through the pool of this zap/);
    const reply = good(); reply.routePlan[0].swapInfo.ammKey = pool.address.toBase58();
    expect(reasonOf(validateJupiterBuild(reply, request, { forbidden }))).toMatch(/through the pool of this zap/);
    expect(reasonOf(validateJupiterBuild(good(), request, { forbidden }))).toBe("ok");
  });

  it("shows the venues of a Dynamic Swap step and skips steps it cannot read", () => {
    const reply = good(), info = reply.routePlan[0].swapInfo;
    reply.routePlan = [
      { bps: 10_000, swapInfo: { ...info, ammKey: "DynamicSwap11111111111111111111111111111112", label: "Dynamic Swap" }, candidateSwaps: [{ ammKey: "a", label: "BisonFi", outAmount: "7", bps: 10_000 }, { label: "GoonFi V2", outAmount: "6", bps: 0 }] },
      { swapInfo: { ...info, ammKey: "DynamicSwap11111111111111111111111111111112", label: undefined, outAmount: undefined } }, null, { swapInfo: 5 }, { swapInfo: {} },
    ];
    const leg = passed(validateJupiterBuild(reply, request));
    expect(leg.hasDynamicSwap).toBe(true);
    expect(leg.hops.map((h) => [h.label, h.outAmount, h.bps])).toEqual([["BisonFi", 7n, 10_000], ["Unknown", 0n, 0], ["Unknown", 0n, 0]]);
    expect(reasonOf(validateJupiterBuild(reply, { ...request, dynamicSwap: false }))).toMatch(/^build_rejected.*chooses its venues on chain/);
    expect(reasonOf(validateJupiterBuild(good(), { ...request, dynamicSwap: false }))).toBe("ok");
  });

  it.each<[string, Partial<JupiterBuildRequest>]>([
    ["no amount", { amount: 0n }], ["an amount above u64", { amount: U64_MAX + 1n }], ["an amount that is no bigint", { amount: 5 as unknown as bigint }],
    ["slippage without a minimum", { slippageBps: 10_000 }], ["negative slippage", { slippageBps: -1 }], ["broken slippage", { slippageBps: 0.5 }],
    ["no accounts", { maxAccounts: 0 }], ["too many accounts", { maxAccounts: 65 }], ["broken accounts", { maxAccounts: 1.5 }], ["one token twice", { outputMint: USDC }],
    ["an empty venue", { excludeDexes: [""] }], ["two venues in one", { excludeDexes: ["Scorch,Whirlpool"] }],
  ])("refuses a request with %s", (_, change) => { expect(reasonOf(validateJupiterBuild(good(), { ...request, ...change }))).toMatch(/^invalid_input/); });

  it("builds the query of the proxy", () => {
    const base = { inputMint: USDC.toBase58(), outputMint: request.outputMint.toBase58(), amount: "1000000", taker: request.taker.toBase58(), slippageBps: "50" };
    expect(jupiterBuildQuery(request)).toEqual(base);
    expect(jupiterBuildQuery({ ...request, maxAccounts: 24 })).toEqual({ ...base, maxAccounts: "24" });
    expect(jupiterBuildQuery({ ...request, dynamicSwap: false, excludeDexes: ["Scorch", "Meteora DLMM"] })).toEqual({ ...base, dynamicSwap: "false", excludeDexes: "Scorch,Meteora DLMM" });
    expect(jupiterBuildQuery({ ...request, excludeDexes: [] })).toEqual(base);
  });

  it("is part of the package root, with the rest of the zap helpers", () => {
    const names = ["JUPITER_PROGRAM_ID", "JupiterNoRouteError", "JupiterZapClient", "MAX_TRANSACTION_STEPS", "MAX_ZAP_ACCOUNTS", "ZAP_WALLET_RESERVE_BYTES", "ZAP_WALLET_RESERVE_STEPS", "buildTokenBalanceGuardIx", "compileJupiterZap", "composeJupiterZapIn", "composeJupiterZapOut", "jupiterBuildQuery", "jupiterSwapSteps", "loadZapWallet", "planJupiterZapIn", "planJupiterZapOut", "quoteExit", "selectLookupTables", "validateJupiterBuild", "zapComputeUnitLimit", "zapForbiddenAccounts", "zapInImbalance"] as const;
    for (const name of names) expect(root[name]).toBe(zaps[name]);
    expect(Object.keys(zaps).sort()).toEqual([...names].sort());
  });

  it("checks a leg again before it is used", () => {
    const leg = passed(validateJupiterBuild(good(), request));
    expect(swapLegProblem(leg, [])).toBeNull();
    expect(swapLegProblem({ ...leg, minOut: leg.minOut + 1n }, [])).toMatch(/minimum/);
    expect(swapLegProblem({ ...leg, minOut: 0n }, [])).toMatch(/minimum/);
    expect(swapLegProblem({ ...leg, outputAccount: key() }, [])).toMatch(/accounts differ/);
    expect(swapLegProblem({ ...leg, inputAccount: key() }, [])).toMatch(/accounts differ/);
    expect(swapLegProblem({ ...leg, request: { ...request, amount: 5n } }, [])).toMatch(/another amount/);
    expect(swapLegProblem(leg, [JUPITER_PROGRAM_ID])).toMatch(/through the pool/);
    expect(() => swapLegProblem({ ...leg, instruction: undefined as never }, [])).toThrow(TypeError);
  });
  it("does not hide a bug behind a result", () => { expect(() => validateJupiterBuild(good(), request, { forbidden: [undefined as never] })).toThrow(TypeError); });
});

/**
 * Seed log budget (2026-12-02): the deploy log estimator against mainnet.
 *
 * `fixtures/deploy-logs/mainnet-deploy-logs.json` holds four landed deploys
 * whose seed transaction overflowed the 10,000-byte log cap (n = 3: cut after
 * the seed's event; n = 6 xStocks: cut before the seed started) and three
 * single-layout deploys simulated on mainnet with complete logs. Every
 * estimate must be ≥ the bytes the runtime logged for the same instructions
 * and, where the measured value is complete, at most 10 % above it (SPL Token
 * ATAs excepted: p-token logs far less than the bound kept for the
 * pre-p-token program).
 */
import { BorshInstructionCoder, Idl } from "@coral-xyz/anchor";
import fixture from "./fixtures/deploy-logs/mainnet-deploy-logs.json";
import largePoolInitialized from "./fixtures/large-pool-initialized-v2.json";
import {
  ATA_CREATE_LOG_BYTES, COMPUTE_BUDGET_LOG_BYTES, INIT_POOL_RUNTIME_LOG_BYTES, PREFUNDED_ACCOUNT_LOG_BYTES, SEED_LOG_BUDGET, SOLANA_LOG_LIMIT,
  cofferEventBytes, estimateDeployLogBytes, initializePoolLogBytes, programDataLogBytes, seedLiquidityLogBytes, setSwapsEnabledLogBytes,
} from "../src/clients/atomicDeploy";
import { COFFER_POOL_IDL } from "../src/idl";
import { decodeContractEvent } from "../src/parsers/contracts";
import { LP_METADATA_GOOD, LP_METADATA_MAX } from "../src/utils/lpMetadata";
import type { LpMetadataArgs } from "../src/types/tx-v61";

const POOL_PROGRAM = "8iQtGj9mcUfFUGaiCpPy89swC3s8YTC8FhVZWfgeZhwu";
const SPL_TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const bytes = (lines: string[]) => lines.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8"), 0);

type Kind = "cb" | "ata" | "init" | "seed" | "pause";
interface Segment { kind: Kind; lines: string[]; bytes: number; complete: boolean; splToken: boolean; permanentDelegate: boolean }
interface Deploy { name: string; tokenCount: number; fundedLegs: number; lpMetadata: LpMetadataArgs; logs: string[]; segments: Segment[]; truncated: boolean }

/** One segment per top-level instruction, from its `invoke [1]` line through its `success` (or the cut). */
function segmentsOf(logs: string[]): Segment[] {
  const out: Segment[] = [];
  for (const line of logs) {
    if (line === "Log truncated") break;
    if (line.endsWith(" invoke [1]")) out.push({ kind: "cb", lines: [], bytes: 0, complete: false, splToken: false, permanentDelegate: false });
    out[out.length - 1].lines.push(line);
  }
  for (const s of out) {
    const program = s.lines[0].split(" ")[1];
    s.kind = program.startsWith("ComputeBudget") ? "cb" : program.startsWith("ATokenGP") ? "ata"
      : s.lines.some((l) => l.endsWith("Instruction: InitializePool")) ? "init"
      : s.lines.some((l) => l.endsWith("Instruction: SeedLiquidity")) ? "seed" : "pause";
    if (s.kind !== "cb" && s.kind !== "ata" && program !== POOL_PROGRAM) throw new Error(`unexpected program ${program}`);
    s.bytes = bytes(s.lines);
    s.complete = s.lines[s.lines.length - 1] === `Program ${program} success`;
    s.splToken = s.lines.some((l) => l.startsWith(`Program ${SPL_TOKEN} invoke`));
    s.permanentDelegate = s.lines.some((l) => l.includes("Mint has a permanent delegate"));
  }
  return out;
}

const initCoder = new BorshInstructionCoder(COFFER_POOL_IDL as unknown as Idl);
const deploys: Deploy[] = [
  ...fixture.landed.map((tx): Deploy => {
    const decoded = initCoder.decode(tx.initData, "base58");
    if (decoded?.name !== "initialize_pool") throw new Error("initialize_pool data did not decode");
    const args = decoded.data as { normalized_weights: unknown[]; lp_metadata: LpMetadataArgs };
    const n = args.normalized_weights.length;
    return { name: tx.signature.slice(0, 6), tokenCount: n, fundedLegs: n, lpMetadata: args.lp_metadata, logs: tx.logMessages, segments: segmentsOf(tx.logMessages), truncated: tx.logMessages.includes("Log truncated") };
  }),
  ...fixture.simulated.map((sim): Deploy => ({
    name: sim.label, tokenCount: sim.tokenCount, fundedLegs: sim.fundedLegs, lpMetadata: sim.lpMetadata, logs: sim.logMessages,
    segments: segmentsOf(sim.logMessages), truncated: sim.logMessages.includes("Log truncated"),
  })),
];
const estimateOf = (d: Deploy, s: Segment): number => ({
  cb: COMPUTE_BUDGET_LOG_BYTES,
  ata: ATA_CREATE_LOG_BYTES,
  init: initializePoolLogBytes({ tokenCount: d.tokenCount, lpMetadata: d.lpMetadata }),
  seed: seedLiquidityLogBytes({ tokenCount: d.tokenCount, fundedLegs: d.fundedLegs }),
  pause: setSwapsEnabledLogBytes(),
})[s.kind];

describe("event sizes from the IDL", () => {
  test("[E01] LiquidityAddedV2 = 115 + 9·(4 + 8n), PoolInitializedV2 = 276 + 81n + metadata, LpTransferFeeUpdated 116, SwapsEnabledUpdatedV2 83", () => {
    const meta = (m: LpMetadataArgs) => ({ lp_name: m.name, lp_symbol: m.symbol, lp_uri: m.uri });
    const metaLen = (m: LpMetadataArgs) => Buffer.byteLength(m.name) + Buffer.byteLength(m.symbol) + Buffer.byteLength(m.uri);
    for (let n = 2; n <= 10; n++) {
      expect(cofferEventBytes("LiquidityAddedV2", n)).toBe(115 + 9 * (4 + 8 * n));
      for (const m of [LP_METADATA_GOOD, LP_METADATA_MAX]) expect(cofferEventBytes("PoolInitializedV2", n, meta(m))).toBe(276 + 81 * n + metaLen(m));
    }
    expect(cofferEventBytes("LpTransferFeeUpdated", 3)).toBe(116);
    expect(cofferEventBytes("SwapsEnabledUpdatedV2", 0)).toBe(83);
    // the committed 1,135-byte N10 PoolInitializedV2 of large-event-receipt.test.ts
    const n10 = decodeContractEvent(largePoolInitialized.sample.base64, "cofferPool");
    if (!n10 || n10.kind !== "PoolInitializedV2") throw new Error("fixture did not decode");
    expect(cofferEventBytes("PoolInitializedV2", 10, { lp_name: n10.data.lp_name, lp_symbol: n10.data.lp_symbol, lp_uri: n10.data.lp_uri })).toBe(1135);
    expect(programDataLogBytes(367)).toBe(14 + 492);
    expect(() => cofferEventBytes("NoSuchEvent", 2)).toThrow(/no event/);
    expect(() => cofferEventBytes("PoolInitializedV2", 2)).toThrow(/lp_name/);
  });

  test("[E02] every Program data line in the mainnet logs has exactly the computed size", () => {
    let checked = 0;
    for (const d of deploys) {
      const strings = { lp_name: d.lpMetadata.name, lp_symbol: d.lpMetadata.symbol, lp_uri: d.lpMetadata.uri };
      for (const line of d.logs.filter((l) => l.startsWith("Program data: "))) {
        const event = decodeContractEvent(line.slice("Program data: ".length), "cofferPool");
        expect(event).not.toBeNull();
        const n = event!.kind === "SwapsEnabledUpdatedV2" ? 0 : d.tokenCount;
        expect([event!.kind, Buffer.byteLength(line)]).toEqual([event!.kind, programDataLogBytes(cofferEventBytes(event!.kind, n, strings))]);
        checked++;
      }
    }
    // 4 landed (init: 2 events each; the n = 3 seeds kept their LiquidityAddedV2) + 3 simulated (3 + 3 + 4 events)
    expect(checked).toBe(4 * 2 + 2 + 3 + 3 + 4);
  });
});

describe("per-instruction calibration against mainnet", () => {
  test("[C01] every complete instruction: estimate ≥ measured, ≤ +10 % (SPL Token ATAs: ≥ only)", () => {
    const ratios: Record<string, number[]> = {};
    for (const d of deploys) {
      for (const s of d.segments.filter((x) => x.complete)) {
        const estimate = estimateOf(d, s);
        expect([d.name, s.kind, estimate >= s.bytes]).toEqual([d.name, s.kind, true]);
        if (!(s.kind === "ata" && s.splToken)) expect([d.name, s.kind, estimate <= s.bytes * 1.1]).toEqual([d.name, s.kind, true]);
        (ratios[s.kind + (s.kind === "ata" ? (s.splToken ? "-spl" : s.permanentDelegate ? "-pd" : "-t22") : "")] ??= []).push(estimate / s.bytes);
      }
    }
    // every kind is covered by at least one complete measurement
    expect(Object.keys(ratios).sort()).toEqual(["ata-pd", "ata-spl", "ata-t22", "cb", "init", "pause", "seed"]);
  });

  test("[C02] the measured mainnet values named in the incident: CB 121, ATA 1,337 / 1,233, init 3,005 (n=3) / 3,325 + 3,369 (n=6)", () => {
    const byName = (prefix: string) => deploys.find((d) => d.name.startsWith(prefix))!;
    const seg = (d: Deploy) => d.segments.map((s) => s.bytes);
    expect(seg(byName("5EGknZ")).slice(0, 7)).toEqual([121, 121, 3005, 1233, 1337, 1337, 1233]);
    expect(seg(byName("3gmeND")).slice(0, 7)).toEqual([121, 121, 3005, 1337, 1337, 1233, 1233]);
    expect(seg(byName("4Pup8z")).slice(0, 6)).toEqual([121, 3325, 1337, 1337, 1337, 1337]);
    expect(seg(byName("4ukpLq")).slice(0, 6)).toEqual([121, 3369, 1337, 1337, 1337, 1337]);
    expect(COMPUTE_BUDGET_LOG_BYTES).toBe(121);
    expect(ATA_CREATE_LOG_BYTES).toBeGreaterThanOrEqual(1337);
    expect(ATA_CREATE_LOG_BYTES).toBeLessThanOrEqual(Math.floor(1233 * 1.1));
    for (const [prefix, measured] of [["5EGknZ", 3005], ["3gmeND", 3005], ["4Pup8z", 3325], ["4ukpLq", 3369]] as const) {
      const d = byName(prefix);
      const init = initializePoolLogBytes({ tokenCount: d.tokenCount, lpMetadata: d.lpMetadata });
      expect(init).toBeGreaterThanOrEqual(measured);
      expect(init).toBeLessThanOrEqual(measured * 1.1);
    }
    // initialize_pool's non-event lines do not depend on n: 2,057 B in every deploy
    for (const d of deploys) {
      const init = d.segments.find((s) => s.kind === "init")!;
      expect(bytes(init.lines.filter((l) => !l.startsWith("Program data: ")))).toBe(2057);
    }
    expect(INIT_POOL_RUNTIME_LOG_BYTES).toBeGreaterThanOrEqual(2057);
  });

  test("[C03] the cut n = 3 seeds: every line up to the event made it; with its own consumed / success lines the seed stays under the estimate", () => {
    for (const prefix of ["5EGknZ", "3gmeND"]) {
      const d = deploys.find((x) => x.name.startsWith(prefix))!;
      const seed = d.segments.find((s) => s.kind === "seed")!;
      expect(seed.complete).toBe(false);
      expect(seed.lines[seed.lines.length - 1].startsWith("Program data: ")).toBe(true);
      // consumed / success of the pool frame, sized like initialize_pool's in the same transaction
      const init = d.segments.find((s) => s.kind === "init")!.lines;
      const full = seed.bytes + Buffer.byteLength(init[init.length - 2]) + Buffer.byteLength(init[init.length - 1]);
      expect(full).toBe(1752);
      const estimate = seedLiquidityLogBytes({ tokenCount: 3 });
      expect(estimate).toBeGreaterThanOrEqual(full);
      expect(estimate).toBeLessThanOrEqual(full * 1.1);
    }
  });

  test("[C04] whole transactions: the landed seed transactions estimate past the cap (auto would refuse them); complete simulated ones within +10 %", () => {
    for (const d of deploys) {
      const count = (k: Kind) => d.segments.filter((s) => s.kind === k).length;
      const programs = fixture.landed.find((tx) => tx.signature.startsWith(d.name))?.programs;
      const shape = programs
        ? {
          computeBudgetIxs: programs.filter((p) => p.startsWith("ComputeBudget")).length,
          ataCreates: programs.filter((p) => p.startsWith("ATokenGP")).length,
          initializePool: true, seedLiquidity: true, setSwapsEnabled: false,
        }
        : { computeBudgetIxs: count("cb"), ataCreates: count("ata"), initializePool: true, seedLiquidity: true, setSwapsEnabled: count("pause") > 0 };
      const estimate = estimateDeployLogBytes({ tokenCount: d.tokenCount, lpMetadata: d.lpMetadata, fundedLegs: d.fundedLegs }, shape);
      expect(estimate).toBeGreaterThanOrEqual(bytes(d.logs));
      if (d.truncated) {
        expect(estimate).toBeGreaterThan(SOLANA_LOG_LIMIT);
      } else {
        expect(estimate).toBeLessThanOrEqual(bytes(d.logs) * 1.1);
      }
    }
    // the landed n = 3 shape (2 CB, init, 4 ATAs, seed) is over the budget, so auto never builds it as one transaction again
    const d = deploys.find((x) => x.name.startsWith("5EGknZ"))!;
    expect(estimateDeployLogBytes({ tokenCount: 3, lpMetadata: d.lpMetadata }, { computeBudgetIxs: 2, initializePool: true, ataCreates: 4, seedLiquidity: true })).toBeGreaterThan(SEED_LOG_BUDGET);
  });
});

describe("estimator rules", () => {
  test("[R01] hook code → Infinity, only in the instruction that runs it", () => {
    expect(initializePoolLogBytes({ tokenCount: 2, lpMetadata: LP_METADATA_GOOD, hooked: true })).toBe(Infinity);
    expect(seedLiquidityLogBytes({ tokenCount: 2, hooked: true })).toBe(Infinity);
    const deploy = { tokenCount: 2, lpMetadata: LP_METADATA_GOOD, registrationHook: true };
    expect(estimateDeployLogBytes(deploy, { initializePool: true, seedLiquidity: true })).toBe(Infinity);
    // OnRegister runs in initialize_pool: a seed transaction without it stays finite
    expect(estimateDeployLogBytes(deploy, { computeBudgetIxs: 1, ataCreates: 3, seedLiquidity: true })).toBe(121 + 3 * 1350 + seedLiquidityLogBytes({ tokenCount: 2 }));
    expect(estimateDeployLogBytes({ ...deploy, registrationHook: false, seedHooks: true }, { ataCreates: 3, seedLiquidity: true })).toBe(Infinity);
  });

  test("[R02] sidelined slots, memo legs, pre-funded accounts, the pause", () => {
    const all = seedLiquidityLogBytes({ tokenCount: 4 });
    expect(seedLiquidityLogBytes({ tokenCount: 4, fundedLegs: 3 })).toBe(all - 253);
    expect(seedLiquidityLogBytes({ tokenCount: 4, memoLegs: 2 })).toBe(all + 2 * 262);
    const init = initializePoolLogBytes({ tokenCount: 4, lpMetadata: LP_METADATA_GOOD });
    expect(initializePoolLogBytes({ tokenCount: 4, lpMetadata: LP_METADATA_GOOD, prefundedAccounts: 2 })).toBe(init + 2 * PREFUNDED_ACCOUNT_LOG_BYTES);
    expect(setSwapsEnabledLogBytes()).toBe(63 + 41 + 94 + 60 + 126);
    expect(estimateDeployLogBytes({ tokenCount: 4, lpMetadata: LP_METADATA_GOOD }, {})).toBe(0);
  });
});

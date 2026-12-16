/**
 * Strict check of a Jupiter `GET /swap/v2/build` reply.
 *
 * The reply is a third party's JSON that came through a proxy. Nothing of it
 * reaches a transaction before it passed this file, and nothing is repaired:
 *
 *   swap instruction   one ExactIn instruction of the Jupiter program. Its
 *                      arguments (input, quoted output, slippage, fees) and its
 *                      accounts (wallet, associated accounts, mints, token
 *                      programs) are decoded and must equal the request.
 *   setup              only associated token accounts of the wallet, paid by
 *                      the wallet, at the canonical address. They become
 *                      `tokenAccounts`; the composer opens the missing ones.
 *   compute budget     dropped; the price is kept as a suggestion.
 *   cleanup, tip, other   refused. With `wrapAndUnwrapSol=false` there are none,
 *                      and the composer owns the wSOL account.
 *   lookup tables      only their addresses; contents are read from the chain.
 *
 * The route plan inside the instruction is not parsed: the Jupiter program is
 * trusted to pay at least the minimum or to fail.
 */
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { PoolInfo } from "../../types/pool";
import { netOfTransferFee, type TransferFee } from "../../math/transferFee";
import { deriveAta } from "../../utils/pda";
import { JupiterBuildRequest, JupiterRouteHop, JupiterSwapLeg, JupiterZapErrorReason, JupiterZapResult, ZapTokenAccount, zapErr, zapOk } from "./types";

export const JUPITER_PROGRAM_ID = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");

const U64_MAX = (1n << 64n) - 1n;
const BPS = 10_000;
const MAX_ROUTE_ACCOUNTS = 64;
/** `swapInfo.ammKey` of a step whose split is chosen on chain. */
const DYNAMIC_SWAP_KEY = "DynamicSwap11111111111111111111111111111112";
/** Jupiter's texts for "this pair / amount / account limit has no route". */
const NO_ROUTE = /no[_ ]routes?[_ ]found|could[_ ]not[_ ]find[_ ]any[_ ]route|route[_ ]not[_ ]found|not[_ ]tradable|insufficient[_ ]liquidity/i;
export const isNoRouteText = (text: string): boolean => NO_ROUTE.test(text);

class Refused extends Error {
  constructor(readonly reason: JupiterZapErrorReason, message: string) { super(message); }
}
function refuse(message: string): never { throw new Refused("build_rejected", message); }

/** Account positions and argument offsets of one ExactIn instruction. */
interface SwapLayout {
  name: string;
  /** Offset of `in_amount`, or `null` when the fixed arguments end the data (V1). */
  argsAt: number | null;
  /** Bytes of `platform_fee_bps`. */
  feeBytes: 1 | 2;
  hasPositiveSlippage: boolean;
  user: number;
  source: number;
  destination: number;
  inputMint: number | null;
  outputMint: number;
  tokenPrograms: readonly [input: number, output: number] | null;
  /** Explicit destination account; the program id stands for "none". */
  otherDestination: number | null;
  /** The Jupiter program itself, the last fixed account. */
  self: number;
  /** The program compares its minimum with what the destination is credited, after a Token-2022 transfer fee. */
  isMinimumNet: boolean;
}

/**
 * Key: Anchor discriminator. Checked against recorded mainnet replies (tests/fixtures/jupiter).
 * `isMinimumNet` was measured for V2 only, in mainnet simulations on 2026-12-16 with outputs that
 * take 1 % and 2.69 %: a minimum equal to the credited amount passes, one unit more fails with 6001.
 */
const SWAP_LAYOUTS: Readonly<Record<string, SwapLayout>> = {
  bb64facc31c4af14: { name: "route_v2", argsAt: 8, feeBytes: 2, hasPositiveSlippage: true, user: 0, source: 1, destination: 2, inputMint: 3, outputMint: 4, tokenPrograms: [5, 6], otherDestination: 7, self: 9, isMinimumNet: true },
  d19853937cfed8e9: { name: "shared_accounts_route_v2", argsAt: 9, feeBytes: 2, hasPositiveSlippage: true, user: 1, source: 2, destination: 5, inputMint: 6, outputMint: 7, tokenPrograms: [8, 9], otherDestination: null, self: 11, isMinimumNet: true },
  e517cb977ae3ad2a: { name: "route", argsAt: null, feeBytes: 1, hasPositiveSlippage: false, user: 1, source: 2, destination: 3, inputMint: null, outputMint: 5, tokenPrograms: null, otherDestination: 4, self: 8, isMinimumNet: false },
  c1209b3341d69c81: { name: "shared_accounts_route", argsAt: null, feeBytes: 1, hasPositiveSlippage: false, user: 2, source: 3, destination: 6, inputMint: 7, outputMint: 8, tokenPrograms: null, otherDestination: null, self: 12, isMinimumNet: false },
};

/** Why a request cannot be sent, or `null`. */
export function buildRequestProblem(request: JupiterBuildRequest): string | null {
  if (typeof request.amount !== "bigint" || request.amount <= 0n || request.amount > U64_MAX) return "The swap amount must be a positive u64";
  if (!Number.isInteger(request.slippageBps) || request.slippageBps < 0 || request.slippageBps >= BPS) return "slippageBps must be an integer in 0..9999";
  if (request.maxAccounts !== undefined && (!Number.isInteger(request.maxAccounts) || request.maxAccounts < 1 || request.maxAccounts > MAX_ROUTE_ACCOUNTS)) return `maxAccounts must be an integer in 1..${MAX_ROUTE_ACCOUNTS}`;
  if (request.excludeDexes?.some((label) => !label || label.includes(","))) return "excludeDexes holds an invalid label";
  if (request.inputMint.equals(request.outputMint)) return "The input and the output of a swap are the same token";
  return null;
}

/** Query string fields of the Coffer backend's `jupiter-build` and of Jupiter `/build`. */
export function jupiterBuildQuery(request: JupiterBuildRequest): Record<string, string> {
  return {
    inputMint: request.inputMint.toBase58(),
    outputMint: request.outputMint.toBase58(),
    amount: request.amount.toString(),
    taker: request.taker.toBase58(),
    slippageBps: String(request.slippageBps),
    ...(request.maxAccounts === undefined ? {} : { maxAccounts: String(request.maxAccounts) }),
    ...(request.dynamicSwap === undefined ? {} : { dynamicSwap: String(request.dynamicSwap) }),
    ...(request.excludeDexes?.length ? { excludeDexes: request.excludeDexes.join(",") } : {}),
  };
}

/** Accounts of the pool that a route must not touch: a trade there would change the price the zap was quoted on. */
export function zapForbiddenAccounts(pool: PoolInfo): PublicKey[] {
  return [pool.address, pool.lpMint, ...pool.tokens.map((t) => t.vault)];
}

// ───────── JSON readers ─────────

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function readU64(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) refuse(`${field} is not an amount`);
  const amount = BigInt(value);
  if (amount > U64_MAX) refuse(`${field} is above u64`);
  return amount;
}

function readKey(value: unknown, field: string): PublicKey {
  if (typeof value !== "string") refuse(`${field} is not an address`);
  try { return new PublicKey(value); } catch { return refuse(`${field} is not an address`); }
}

function readInstruction(value: unknown, field: string): TransactionInstruction {
  if (!isObject(value) || !Array.isArray(value.accounts) || typeof value.data !== "string") refuse(`${field} is not an instruction`);
  const data = Buffer.from(value.data, "base64");
  if (data.toString("base64") !== value.data) refuse(`${field} has invalid data`);
  return new TransactionInstruction({
    programId: readKey(value.programId, `${field}.programId`),
    keys: value.accounts.map((account: unknown) => {
      if (!isObject(account) || typeof account.isSigner !== "boolean" || typeof account.isWritable !== "boolean") refuse(`${field} has an invalid account`);
      return { pubkey: readKey(account.pubkey, `${field}.account`), isSigner: account.isSigner, isWritable: account.isWritable };
    }),
    data,
  });
}

function readList(value: unknown, field: string): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) refuse(`${field} is not a list`);
  return value;
}

// ───────── parts of the reply ─────────

/** The associated account of `user` for `mint`, under whichever token program matches `address`. */
function associatedProgram(address: PublicKey, user: PublicKey, mint: PublicKey): PublicKey | undefined {
  return [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].find((program) => deriveAta(user, mint, program).equals(address));
}

function checkSwap(ix: TransactionInstruction, request: JupiterBuildRequest, quotedOut: bigint): Pick<JupiterSwapLeg, "inputAccount" | "outputAccount" | "inputTokenProgram" | "outputTokenProgram"> {
  if (!ix.programId.equals(JUPITER_PROGRAM_ID)) refuse("the swap does not call the Jupiter program");
  const layout = SWAP_LAYOUTS[ix.data.subarray(0, 8).toString("hex")];
  if (!layout) refuse("the swap is not an exact-input instruction of Jupiter");

  const fixed = 8 + 8 + 2 + layout.feeBytes + (layout.hasPositiveSlippage ? 2 : 0);
  const at = layout.argsAt ?? ix.data.length - fixed;
  // The route plan (at least its u32 length) follows the arguments in V2 and precedes them in V1.
  if (layout.argsAt === null ? at < 8 + 4 : ix.data.length < at + fixed + 4) refuse(`${layout.name} data is too short`);
  if (ix.keys.length <= layout.self) refuse(`${layout.name} has too few accounts`);

  if (ix.data.readBigUInt64LE(at) !== request.amount) refuse("the swap spends another amount than requested");
  if (ix.data.readBigUInt64LE(at + 8) !== quotedOut) refuse("the swap is built on another quote than the reply shows");
  if (ix.data.readUInt16LE(at + 16) !== request.slippageBps) refuse("the swap has another slippage than requested");
  const platformFee = layout.feeBytes === 2 ? ix.data.readUInt16LE(at + 18) : ix.data.readUInt8(at + 18);
  const positiveSlippage = layout.hasPositiveSlippage ? ix.data.readUInt16LE(at + 20) : 0;
  if (platformFee !== 0 || positiveSlippage !== 0) refuse("the swap charges a platform fee");

  const key = (index: number): PublicKey => ix.keys[index].pubkey;
  if (!key(layout.self).equals(JUPITER_PROGRAM_ID)) refuse(`${layout.name} has an unknown account layout`);
  if (!key(layout.user).equals(request.taker) || !ix.keys[layout.user].isSigner) refuse("the swap is not authorised by the wallet");
  if (ix.keys.some((meta) => meta.isSigner && !meta.pubkey.equals(request.taker))) refuse("the swap needs another signature");

  const inputAccount = key(layout.source), outputAccount = key(layout.destination);
  const inputTokenProgram = associatedProgram(inputAccount, request.taker, request.inputMint);
  const outputTokenProgram = associatedProgram(outputAccount, request.taker, request.outputMint);
  if (!inputTokenProgram || !ix.keys[layout.source].isWritable) return refuse("the swap does not spend from the wallet's associated account");
  if (!outputTokenProgram || !ix.keys[layout.destination].isWritable) return refuse("the swap does not pay to the wallet's associated account");
  if (layout.otherDestination !== null && !key(layout.otherDestination).equals(JUPITER_PROGRAM_ID) && !key(layout.otherDestination).equals(outputAccount)) refuse("the swap pays to another account");
  if (layout.inputMint !== null && !key(layout.inputMint).equals(request.inputMint)) refuse("the swap names another input token");
  if (!key(layout.outputMint).equals(request.outputMint)) refuse("the swap names another output token");
  if (layout.tokenPrograms && !(key(layout.tokenPrograms[0]).equals(inputTokenProgram) && key(layout.tokenPrograms[1]).equals(outputTokenProgram))) refuse("the swap names another token program");
  return { inputAccount, outputAccount, inputTokenProgram, outputTokenProgram };
}

/** Why a leg must not go into a transaction, or `null`. Repeats the checks on the instruction itself, so a leg that was built or changed by hand does not pass. */
export function swapLegProblem(leg: JupiterSwapLeg, forbidden: PublicKey[]): string | null {
  try {
    const accounts = checkSwap(leg.instruction, leg.request, leg.quotedOut);
    if (!accounts.inputAccount.equals(leg.inputAccount) || !accounts.outputAccount.equals(leg.outputAccount)) refuse("its accounts differ from the instruction");
    if (leg.minOut <= 0n || leg.minOut > guaranteedOut(leg.quotedOut, leg.request.slippageBps)) refuse("its minimum is not what the program enforces");
    const blocked = new Set(forbidden.map((k) => k.toBase58()));
    if (leg.instruction.keys.some((meta) => blocked.has(meta.pubkey.toBase58()))) refuse("it goes through the pool of this zap");
    return null;
  } catch (e) {
    if (e instanceof Refused) return e.message;
    throw e;
  }
}

/**
 * What the wallet is credited when the swap pays `amount`, its `minOut` or `quotedOut`. `fee` is the
 * transfer fee of the output token. V2 amounts are already net of it; for V1 that was not measured,
 * so the fee comes off and the result is a lower bound.
 */
export function creditedOut(leg: JupiterSwapLeg, amount: bigint, fee: TransferFee | null | undefined): bigint {
  return SWAP_LAYOUTS[leg.instruction.data.subarray(0, 8).toString("hex")]?.isMinimumNet ? amount : netOfTransferFee(fee, amount);
}

/** The program derives its minimum from the quote and the slippage and rounds it up (measured). This rounds down, so it is never above what the program enforces. */
const guaranteedOut = (quotedOut: bigint, slippageBps: number): bigint => (quotedOut * BigInt(BPS - slippageBps)) / BigInt(BPS);

/** One setup instruction: an associated account of the wallet, paid by the wallet. */
function readTokenAccount(ix: TransactionInstruction, user: PublicKey): ZapTokenAccount {
  const isCreate = ix.data.length === 0 || (ix.data.length === 1 && ix.data[0] <= 1);
  if (!ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) || !isCreate || ix.keys.length !== 6) refuse("the setup holds something else than opening a token account");
  const [payer, address, owner, mint, system, tokenProgram] = ix.keys.map((meta) => meta.pubkey);
  if (!payer.equals(user) || !owner.equals(user) || ix.keys.some((meta, index) => meta.isSigner && index !== 0)) refuse("the setup opens an account for somebody else");
  if (!system.equals(SystemProgram.programId) || !(tokenProgram.equals(TOKEN_PROGRAM_ID) || tokenProgram.equals(TOKEN_2022_PROGRAM_ID))) refuse("the setup names an unknown program");
  if (!address.equals(deriveAta(user, mint, tokenProgram))) refuse("the setup opens an account at another address");
  return { address, owner, mint, tokenProgram };
}

function readUnitPrice(instructions: TransactionInstruction[]): bigint | null {
  if (instructions.some((ix) => !ix.programId.equals(ComputeBudgetProgram.programId))) refuse("the compute budget calls another program");
  const price = instructions.find((ix) => ix.data.length === 9 && ix.data[0] === 3);
  return price ? price.data.readBigUInt64LE(1) : null;
}

/** Display data only: a step that cannot be read is left out. */
function readHops(routePlan: unknown[]): { hops: JupiterRouteHop[]; ammKeys: string[]; hasDynamicSwap: boolean } {
  const hops: JupiterRouteHop[] = [], ammKeys: string[] = [];
  let hasDynamicSwap = false;
  const amount = (value: unknown): bigint => (typeof value === "string" && /^\d{1,20}$/.test(value) ? BigInt(value) : 0n);
  for (const step of routePlan) {
    if (!isObject(step) || !isObject(step.swapInfo)) continue;
    const info = step.swapInfo, venues = Array.isArray(step.candidateSwaps) ? step.candidateSwaps.filter(isObject) : [];
    const isDynamic = info.ammKey === DYNAMIC_SWAP_KEY || venues.length > 0;
    hasDynamicSwap = hasDynamicSwap || isDynamic;
    const hop = (source: Json): JupiterRouteHop => ({
      label: typeof source.label === "string" ? source.label : "Unknown", ammKey: String(source.ammKey ?? ""),
      inputMint: String(info.inputMint ?? ""), outputMint: String(info.outputMint ?? ""),
      inAmount: amount(info.inAmount), outAmount: amount(source.outAmount), bps: typeof source.bps === "number" ? source.bps : 0,
    });
    ammKeys.push(String(info.ammKey ?? ""), ...venues.map((venue) => String(venue.ammKey ?? "")));
    const used = venues.filter((venue) => typeof venue.bps === "number" && venue.bps > 0);
    if (used.length) hops.push(...used.map(hop));
    else hops.push(hop({ ...info, bps: step.bps }));
  }
  return { hops, ammKeys, hasDynamicSwap };
}

// ───────── entry point ─────────

/**
 * Check `response` (untrusted JSON) against the request it answers.
 * `forbidden`: accounts that must not be part of the route, see
 * `zapForbiddenAccounts`.
 */
export function validateJupiterBuild(response: unknown, request: JupiterBuildRequest, options: { forbidden?: PublicKey[] } = {}): JupiterZapResult<JupiterSwapLeg> {
  const problem = buildRequestProblem(request);
  if (problem) return zapErr("invalid_input", problem);
  try {
    return zapOk(readBuild(response, request, options.forbidden ?? []));
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    const text = e.reason === "build_rejected" ? `The Jupiter route was refused: ${e.message}` : e.message;
    return zapErr(e.reason, text, e);
  }
}

function readBuild(response: unknown, request: JupiterBuildRequest, forbidden: PublicKey[]): JupiterSwapLeg {
  if (!isObject(response)) refuse("the reply is not an object");
  if (response.swapInstruction === undefined && typeof response.error === "string") {
    throw isNoRouteText(response.error) ? new Refused("no_route", "Jupiter has no route for this swap") : new Refused("build_failed", "Jupiter could not build this swap");
  }

  if (response.swapMode !== "ExactIn") refuse("it is not an exact-input swap");
  if (response.transactionVersion !== undefined && response.transactionVersion !== 0) refuse("it is built for another transaction version");
  if (response.inputMint !== request.inputMint.toBase58() || response.outputMint !== request.outputMint.toBase58()) refuse("it trades other tokens than requested");
  if (readU64(response.inAmount, "inAmount") !== request.amount) refuse("it trades another amount than requested");
  const quotedOut = readU64(response.outAmount, "outAmount"), threshold = readU64(response.otherAmountThreshold, "otherAmountThreshold");
  if (threshold > quotedOut) refuse("its minimum is above its quote");
  if (response.cleanupInstruction != null || response.tipInstruction != null || readList(response.otherInstructions, "otherInstructions").length) refuse("it holds instructions that were not requested");

  const instruction = readInstruction(response.swapInstruction, "swapInstruction");
  const accounts = checkSwap(instruction, request, quotedOut);
  const { hops, ammKeys, hasDynamicSwap } = readHops(readList(response.routePlan, "routePlan"));
  if (hasDynamicSwap && request.dynamicSwap === false) refuse("it chooses its venues on chain");
  const blocked = new Set(forbidden.map((k) => k.toBase58()));
  if (instruction.keys.some((meta) => blocked.has(meta.pubkey.toBase58())) || ammKeys.some((k) => blocked.has(k))) refuse("it goes through the pool of this zap");

  const tokenAccounts = new Map<string, ZapTokenAccount>();
  for (const value of readList(response.setupInstructions, "setupInstructions")) {
    const account = readTokenAccount(readInstruction(value, "setupInstructions"), request.taker);
    tokenAccounts.set(account.address.toBase58(), account);
  }
  const tables = response.addressesByLookupTableAddress ?? {};
  if (!isObject(tables)) refuse("addressesByLookupTableAddress is not an object");

  const derived = guaranteedOut(quotedOut, request.slippageBps), minOut = threshold < derived ? threshold : derived;
  if (minOut === 0n) throw new Refused("amount_too_small", "The amount is too small for a swap with a guaranteed output");
  const impact = typeof response.priceImpactPct === "string" || typeof response.priceImpactPct === "number" ? Number(response.priceImpactPct) : NaN;

  return {
    request, ...accounts, quotedOut, minOut,
    priceImpactPct: Number.isFinite(impact) ? impact : null,
    instruction, tokenAccounts: [...tokenAccounts.values()],
    lookupTableAddresses: Object.keys(tables).map((k) => readKey(k, "addressesByLookupTableAddress")),
    hops, hasDynamicSwap,
    computeUnitPriceMicroLamports: readUnitPrice(readList(response.computeBudgetInstructions, "computeBudgetInstructions").map((value) => readInstruction(value, "computeBudgetInstructions"))),
  };
}

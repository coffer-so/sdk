/**
 * Example 03 — Swap on a live mainnet pool: sync → quoteSwap → buildSwapTx.
 *
 * Run: npx ts-node examples/03-quote-swap.ts
 *
 * Nothing is signed or sent. Optional environment:
 *   RPC_URL       your RPC (default: the SDK's public endpoints)
 *   POOL_ADDRESS  a pool of the mainnet v6.1 program (default: a SOL / USDC / cbBTC pool)
 *   IN_MINT, OUT_MINT, AMOUNT_IN (raw units)
 *   USER_WALLET   a wallet that holds the input token — also simulates the swap
 */
import BN from "bn.js";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { CofferPoolClient, compileBuiltTx, getConfig } from "../src";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

async function main() {
  // Program IDs come from the config, never from the IDL or a hand-copied string.
  const config = getConfig("mainnet", { rpcEndpoint: process.env.RPC_URL });
  const poolAddress = new PublicKey(process.env.POOL_ADDRESS ?? "6NjpZAqu5BHnNf9xMKgesVS6WBGE4ZLT8DvrdsGCjLg5");
  const client = new CofferPoolClient({ config, poolAddress });

  // 1. Pool state, mints, LP supply and Clock of one slot.
  const synced = await client.sync();
  if (!synced.ok) throw new Error(synced.error.humanMessage);
  const pool = synced.data;
  // An active pool hook needs its own accounts (`resolveHookSlice`); this example does not add them.
  if (pool.hook?.active) throw new Error("This example requires a pool without an active pool hook");

  const indexOf = (mint: string) => {
    const index = pool.tokens.findIndex((t) => t.mint.toBase58() === mint);
    if (index < 0) throw new Error(`${mint} is not in pool ${poolAddress.toBase58()}`);
    return index;
  };
  const tokenInIndex = indexOf(process.env.IN_MINT ?? SOL);
  const tokenOutIndex = indexOf(process.env.OUT_MINT ?? USDC);
  const amountIn = new BN(process.env.AMOUNT_IN ?? "10000000"); // raw units: 0.01 SOL

  // 2. Quote. Slippage is in hundredths of a basis point: 5_000 = 0.5 %.
  const quoted = client.quoteSwap(tokenInIndex, tokenOutIndex, amountIn, 5_000);
  if (!quoted.ok) throw new Error(quoted.error.humanMessage);
  const quote = quoted.data;
  if (quote.minAmountOut.isZero()) throw new Error("Amount too small: the swap would pay nothing");
  console.log("program         =", config.programs.cofferPool.toBase58());
  console.log("amountIn        =", quote.amountIn.toString());
  console.log("wallet receives =", quote.amountOutReceived.toString());
  console.log("minAmountOut    =", quote.minAmountOut.toString());
  console.log("feeAmount       =", quote.feeAmount.toString(), "(input token)");
  console.log("priceImpact     =", (quote.priceImpactHbps / 10_000).toFixed(4), "%");

  // 3. Build. The transaction creates the output token account when it is missing;
  //    the input account must exist and hold amountIn (wrap SOL into wSOL first).
  const user = process.env.USER_WALLET ? new PublicKey(process.env.USER_WALLET) : Keypair.generate().publicKey;
  const params = { user, tokenInIndex, tokenOutIndex, amountIn };
  // Token-2022 transfer hooks and memo accounts; empty for plain mints.
  const extras = await client.resolveSwapExtraAccounts({ ...params, amountOut: quote.amountOut });
  if (!extras.ok) throw new Error(extras.error.humanMessage);
  const built = client.buildSwapTx({ ...params, minAmountOut: quote.minAmountOut, extraAccounts: extras.data });
  if (!built.ok) throw new Error(built.error.humanMessage);
  console.log("instructions    =", built.data.instructions.map((ix) => ix.programId.toBase58()).join(", "));

  // 4. Compile an unsigned v0 transaction. The wallet signs compiled.data.tx, the caller sends it.
  const connection = new Connection(config.defaults.rpcEndpoint, "confirmed");
  const compiled = await compileBuiltTx(connection, user, built.data, pool);
  if (!compiled.ok) throw new Error(compiled.error.humanMessage);
  console.log("message bytes   =", compiled.data.tx.message.serialize().length);

  if (process.env.USER_WALLET) {
    const { value } = await connection.simulateTransaction(compiled.data.tx, { sigVerify: false, replaceRecentBlockhash: true });
    console.log("simulation      =", value.err ? JSON.stringify(value.err) : `ok, ${value.unitsConsumed} CU`);
    if (value.err) console.log((value.logs ?? []).join("\n"));
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});

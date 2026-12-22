/**
 * Example 01 — Initialise the SDK for a given network.
 *
 * Run: `npx ts-node examples/01-init-sdk.ts`
 */
import { getConfig, CofferPoolClient, CofferBackendClient } from "../src";
import { PublicKey } from "@solana/web3.js";

const config = getConfig("mainnet", {
  rpcEndpoint: process.env.RPC_URL, // omit to use the SDK's public endpoints
  backendEndpoint: "https://api.coffer.so",
  slippageHundredthsBps: 50_000, // 5 %
  cuLimit: 1_400_000,
  rpcTimeoutMs: 2_000,
});

console.log("Network:", config.network);
console.log("Programs:", {
  cofferPool: config.programs.cofferPool.toBase58(),
  singleTokenLiquidity: config.programs.singleTokenLiquidity.toBase58(),
});
// RPC_URL may carry an API key: print only the host.
console.log("RPC:", new URL(config.defaults.rpcEndpoint).host);

// Backend client
const backend = new CofferBackendClient({ apiEndpoint: config.backendEndpoint! });
void backend;

// Pool client (a live SOL / USDC / cbBTC pool)
const poolAddr = new PublicKey("6NjpZAqu5BHnNf9xMKgesVS6WBGE4ZLT8DvrdsGCjLg5");
const pool = new CofferPoolClient({
  config,
  poolAddress: poolAddr,
});
void pool;

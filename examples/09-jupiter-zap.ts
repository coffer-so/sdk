/**
 * Quote a Jupiter zap into a pool. Nothing is signed or sent; the script
 * prints the plan, the guarantees and the size of the transaction.
 *
 * Run: npx ts-node examples/09-jupiter-zap.ts <pool> <inputMint> <amountInRaw> [wallet] [rpc]
 * Uses Jupiter without a key, one request every two seconds. An app must ask
 * through its own server: the key is a secret.
 */
import { Keypair, PublicKey } from "@solana/web3.js";
import { CofferPoolClient, compileJupiterZap, getConfig, jupiterBuildQuery, JupiterZapClient, type FetchJupiterBuild } from "../src";

let queue: Promise<unknown> = Promise.resolve();
const fetchBuild: FetchJupiterBuild = (request, signal) => {
  const reply = queue.then(async () => {
    const query = new URLSearchParams({ ...jupiterBuildQuery(request), wrapAndUnwrapSol: "false" });
    const response = await fetch(`https://api.jup.ag/swap/v2/build?${query}`, { signal });
    if (response.status === 429 || response.status >= 500) throw new Error(`Jupiter: HTTP ${response.status}`);
    return response.json(); // also the body of a 400: it says when there is no route
  });
  queue = reply.catch(() => undefined).then(() => new Promise((resolve) => setTimeout(resolve, 2_000)));
  return reply;
};

async function main() {
  const [poolArg, mintArg, amountArg, walletArg, rpc] = process.argv.slice(2);
  if (!poolArg || !mintArg || !amountArg) throw new Error("usage: <pool> <inputMint> <amountInRaw> [wallet] [rpc]");
  const config = getConfig("mainnet", rpc ? { rpcEndpoints: [rpc] } : {});
  const pool = new CofferPoolClient({ config, poolAddress: new PublicKey(poolArg) });
  const user = walletArg ? new PublicKey(walletArg) : Keypair.generate().publicKey; // a stand-in is fine for a preview

  const quote = await new JupiterZapClient({ pool, fetchBuild }).quoteZapIn({ user, inputMint: new PublicKey(mintArg), amountIn: BigInt(amountArg), slippageBps: 50 });
  if (!quote.ok) throw new Error(`${quote.error.reason}: ${quote.error.humanMessage}`);
  const zap = quote.data;
  console.log("route:", zap.route, zap.swaps.map((s) => `token ${s.tokenIndex} via ${s.leg.hops.map((h) => h.label).join(" + ")}`));
  console.log("estimated LP:", String(zap.estimatedLp), "minimum:", String(zap.minimumLp));
  console.log("may stay in the wallet:", zap.leftovers.map((l) => `${l.mint.toBase58()} ${l.minimum}..${l.expected}`));
  console.log("wallet:", { needs: String(zap.wallet.inputAmount), has: String(zap.wallet.inputBalance), lamports: String(zap.wallet.requiredLamports) });

  const compiled = compileJupiterZap({ zap, blockhash: PublicKey.default.toBase58() });
  if (!compiled.ok) throw new Error(compiled.error.humanMessage);
  console.log(`transaction: ${compiled.data.wireBytes} bytes, ${compiled.data.accountLocks} accounts, ${compiled.data.lookupTables.length} lookup tables`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

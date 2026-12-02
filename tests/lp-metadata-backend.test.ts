/**
 * LP token metadata kept by the backend: `assertLpMetadataUri` (the check
 * of the draft's uri before it goes on chain) and the `CofferBackendClient`
 * LP metadata routes (paths, methods, bodies, unwrapping, error body).
 */
import BN from "bn.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import { assertLpMetadataUri, CofferBackendClient, derivePoolPda, deriveLpMint } from "../src";
import { LP_URI_MAX_LEN } from "../src/config";

const programId = Keypair.generate().publicKey;
const config = Keypair.generate().publicKey;
const [pool] = derivePoolPda(programId, config, new BN(42));
const [lpMint] = deriveLpMint(programId, pool);
const mint = lpMint.toBase58();
const uri = `https://api.coffer.so/lp/${mint}.json`;

describe("assertLpMetadataUri", () => {
  test("accepts the backend's uri of the locally derived LP mint (string or PublicKey)", () => {
    expect(() => assertLpMetadataUri(uri, mint)).not.toThrow();
    expect(() => assertLpMetadataUri(uri, lpMint)).not.toThrow();
    // Any host and a base path: the host is the backend's own setting.
    expect(() => assertLpMetadataUri(`https://stand.example.test/v2/lp/${mint}.json`, mint)).not.toThrow();
  });

  test("refuses the uri of another LP mint", () => {
    const other = Keypair.generate().publicKey.toBase58();
    expect(() => assertLpMetadataUri(`https://api.coffer.so/lp/${other}.json`, mint)).toThrow(/is not the metadata of LP mint/);
  });

  test("refuses a uri that breaks the on-chain rule", () => {
    for (const bad of [
      `http://api.coffer.so/lp/${mint}.json`,
      ` https://api.coffer.so/lp/${mint}.json`,
      `https://api.coffer.so/lp/${mint}.json `,
      `https://${"a".repeat(LP_URI_MAX_LEN)}/lp/${mint}.json`,
      "",
    ]) {
      expect(() => assertLpMetadataUri(bad, mint)).toThrow(/on-chain rule/);
    }
  });

  test("refuses an ipfs:// or ar:// uri although the program accepts it (indexers fetch http(s) only)", () => {
    for (const bad of [`ipfs://bafy/lp/${mint}.json`, `ar://tx/lp/${mint}.json`]) {
      expect(() => assertLpMetadataUri(bad, mint)).toThrow(/must be https/);
    }
  });

  test("refuses a path that does not end with /lp/<mint>.json", () => {
    for (const bad of [
      `https://api.coffer.so/lp/${mint}.json?v=1`,
      `https://api.coffer.so/lp/${mint}.json?`,
      `https://api.coffer.so/lp/${mint}.json#x`,
      `https://api.coffer.so/lp/${mint}.json#`,
      `https://api.coffer.so/lp/${mint}`,
      `https://api.coffer.so/xlp/${mint}.json`,
      `https://api.coffer.so/lp/${mint}.json/`,
      `https://api.coffer.so/lp/${mint.toLowerCase()}.json`,
      `https:///lp/${mint}.json`,
      `https://evil.example/?/lp/${mint}.json`,
    ]) {
      expect(() => assertLpMetadataUri(bad, mint)).toThrow(/is not the metadata of LP mint/);
    }
  });

  test("refuses an LP mint that is not a public key", () => {
    expect(() => assertLpMetadataUri(uri, "not-a-key")).toThrow(/not a valid public key/);
    expect(() => assertLpMetadataUri("https://api.coffer.so/lp/.json", "")).toThrow();
  });
});

describe("CofferBackendClient LP metadata routes", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function mockFetch(status: number, body: unknown) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    return calls;
  }

  const poolAddress = pool.toBase58();
  const view = {
    poolAddress, lpMint: mint, status: "active", uri, onchainUri: uri, usedByWallets: true, nameLocked: true,
    name: "Degen Desk Index", symbol: "DESK", description: null, image: null, website: null, document: { name: "Degen Desk Index" },
  };
  const client = new CofferBackendClient({ apiEndpoint: "https://api.example.test/" });

  test("paths, methods and bodies; the view is unwrapped from { success, data }", async () => {
    const calls = mockFetch(200, { success: true, data: view });
    const draft = await client.createLpMetadataDraft({ poolAddress, name: "Degen Desk Index", symbol: "DESK" });
    expect(draft.ok && draft.data).toEqual(view);
    await client.getLpMetadata(poolAddress);
    await client.updateLpMetadata(poolAddress, { description: null, website: "https://x.com/coffer_so" });
    await client.updateLpName(poolAddress, "Desk");
    await client.updateLpSymbol(poolAddress, "DSK");
    await client.updateLpDescription(poolAddress, null);
    await client.updateLpWebsite(poolAddress, "");
    await client.updateLpTwitter(poolAddress, "https://x.com/coffer_so");
    await client.updateLpTelegram(poolAddress, null);
    await client.updateLpDiscord(poolAddress, "https://discord.gg/coffer");
    await client.uploadLpImage(poolAddress, "data:image/png;base64,AAAA");
    await client.removeLpImage(poolAddress);
    const admin = `https://api.example.test/api/pools/admin/${poolAddress}/lp-metadata`;
    expect(calls.map((c) => [c.init.method, c.url, c.init.body === undefined ? undefined : JSON.parse(String(c.init.body))])).toEqual([
      ["POST", "https://api.example.test/api/pools/lp-metadata/drafts", { poolAddress, name: "Degen Desk Index", symbol: "DESK" }],
      ["GET", `https://api.example.test/api/pools/${poolAddress}/lp-metadata`, undefined],
      ["PUT", admin, { description: null, website: "https://x.com/coffer_so" }],
      ["PUT", `${admin}/name`, { name: "Desk" }],
      ["PUT", `${admin}/symbol`, { symbol: "DSK" }],
      ["PUT", `${admin}/description`, { description: null }],
      ["PUT", `${admin}/website`, { website: "" }],
      ["PUT", `${admin}/twitter`, { twitter: "https://x.com/coffer_so" }],
      ["PUT", `${admin}/telegram`, { telegram: null }],
      ["PUT", `${admin}/discord`, { discord: "https://discord.gg/coffer" }],
      ["PUT", `${admin}/image`, { image: "data:image/png;base64,AAAA" }],
      ["POST", `${admin}/image/remove`, {}],
    ]);
  });

  test("a failure keeps the backend's code and body; 409 is not re-sent", async () => {
    const body = { success: false, error: "lp_name_locked: name and symbol are fixed on chain", code: "lp_name_locked" };
    const calls = mockFetch(409, body);
    const res = await client.updateLpName(poolAddress, "Desk");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const cause = res.error.cause as { status?: number; code?: string; body?: unknown };
    expect(cause.status).toBe(409);
    expect(cause.code).toBe("lp_name_locked");
    expect(cause.body).toEqual(body);
    expect(calls).toHaveLength(1);
  });

  test("deprecated routes keep their paths", async () => {
    const calls = mockFetch(200, { success: true, data: { poolAddress, imageUrl: null } });
    await client.uploadPoolImage(poolAddress, "AAAA");
    await client.removePoolImage(poolAddress);
    await client.renamePool(poolAddress, "Desk");
    expect(calls.map((c) => c.url)).toEqual([
      `https://api.example.test/api/pools/admin/${poolAddress}/image`,
      `https://api.example.test/api/pools/admin/${poolAddress}/image/remove`,
      `https://api.example.test/api/pools/admin/${poolAddress}/name`,
    ]);
  });
});

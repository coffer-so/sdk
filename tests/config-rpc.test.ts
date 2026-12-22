import { PublicKey } from "@solana/web3.js";
import { CofferPoolClient, getConfig } from "../src";

describe("RPC defaults in config", () => {
  test("mainnet config exposes a no-key fallback endpoint list", () => {
    const cfg = getConfig("mainnet");

    expect(cfg.defaults.rpcEndpoint).toBe("https://api.mainnet-beta.solana.com");
    expect(cfg.defaults.rpcEndpoints).toEqual([
      "https://api.mainnet-beta.solana.com",
      "https://solana-rpc.publicnode.com",
      "https://solana.api.pocket.network",
    ]);
    expect(cfg.defaults.rpcTimeoutMs).toBe(2_000);
  });

  test("rpcEndpoint override is used alone: no public fallbacks behind the caller's back (SDC-2)", () => {
    const cfg = getConfig("mainnet", {
      rpcEndpoint: "https://paid.rpc.example",
    });

    expect(cfg.defaults.rpcEndpoint).toBe("https://paid.rpc.example");
    expect(cfg.defaults.rpcEndpoints).toEqual(["https://paid.rpc.example"]);
  });

  test("appendPublicRpcFallbacks opts in to the default fallback list after rpcEndpoint", () => {
    const cfg = getConfig("mainnet", {
      rpcEndpoint: "https://paid.rpc.example",
      appendPublicRpcFallbacks: true,
    });

    expect(cfg.defaults.rpcEndpoint).toBe("https://paid.rpc.example");
    expect(cfg.defaults.rpcEndpoints).toEqual([
      "https://paid.rpc.example",
      "https://api.mainnet-beta.solana.com",
      "https://solana-rpc.publicnode.com",
      "https://solana.api.pocket.network",
    ]);
  });

  test("rpcEndpoints override replaces the default fallback list", () => {
    const cfg = getConfig("mainnet", {
      rpcEndpoints: ["https://one.rpc", "https://two.rpc"],
      rpcTimeoutMs: 750,
    });

    expect(cfg.defaults.rpcEndpoint).toBe("https://one.rpc");
    expect(cfg.defaults.rpcEndpoints).toEqual(["https://one.rpc", "https://two.rpc"]);
    expect(cfg.defaults.rpcTimeoutMs).toBe(750);
  });

  test("CofferPoolClient uses config RPC defaults when rpc is omitted", () => {
    const cfg = getConfig("mainnet", {
      rpcEndpoints: ["https://one.rpc", "https://two.rpc"],
      rpcTimeoutMs: 750,
    });

    const client = new CofferPoolClient({
      config: cfg,
      poolAddress: PublicKey.default,
    });

    expect(client.rpc.endpoints).toEqual(["https://one.rpc", "https://two.rpc"]);
  });

  test("CofferPoolClient preserves explicit single-endpoint rpc configuration", () => {
    const cfg = getConfig("mainnet", {
      rpcEndpoints: ["https://one.rpc", "https://two.rpc"],
    });

    const client = new CofferPoolClient({
      config: cfg,
      poolAddress: PublicKey.default,
      rpc: { endpoint: "https://explicit.rpc" },
    });

    expect(client.rpc.endpoints).toEqual(["https://explicit.rpc"]);
  });
});

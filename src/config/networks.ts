import { PublicKey } from "@solana/web3.js";
import { COFFER_REWARDS_PROGRAM_ID } from "../rewards/constants";

export type Network = "mainnet" | "devnet" | "localnet";

export interface NetworkPrograms {
  cofferPool: PublicKey;
  singleTokenLiquidity: PublicKey;
  protocolAdmin: PublicKey;
  /**
   * coffer_rewards (boost payouts, since 1.5.0). Optional so hand-built
   * configs keep compiling; read it with `programId(cfg, "cofferRewards")`,
   * which falls back to `COFFER_REWARDS_PROGRAM_ID`.
   */
  cofferRewards?: PublicKey;
}

/** coffer_rewards on the v6.1 devnet stand (`DEVNET_V61_PROGRAMS`). */
export const DEVNET_V61_REWARDS_PROGRAM_ID = new PublicKey("AWX5kWCVJ6UxBtQceNM6G39sq1n8DjJPSpHbtS345pP7");

/**
 * Devnet stand that runs the v6.1 release candidate (rc9, fresh deployment of 2026-11-24;
 * the earlier upgraded-in-place factory was closed). The default
 * `getConfig("devnet")` table since SDC-7.
 */
export const DEVNET_V61_PROGRAMS: NetworkPrograms = {
  cofferPool: new PublicKey("6dBwFi4fJX2uuQQPvsnjSMF1WRZz2hL1iBGJ2AKfUSem"),
  singleTokenLiquidity: new PublicKey("3z28EafwCzVHGFRXDXDbfhQ3wHA6hMJguHXxaDsmct59"),
  protocolAdmin: new PublicKey("HXNSDFfFhY9mJp8NATAuWSLfp2eFDtRddnPgGoesm8i7"),
  cofferRewards: DEVNET_V61_REWARDS_PROGRAM_ID,
};

/**
 * The retired v6 devnet stand (contracts v6 `7d753b3` with devnet
 * `declare_id`s, deployed 2026-10-10; the default devnet table before SDC-7).
 * Treasury PDA HLpyYUeWmz7VfNgJG5ZMj4vnpqiJXYUSY9SNwy3u1NVW, CofferPoolConfig
 * 5GTgLMeodBEovfDnwYjpt8ndw8hUcifQJVMVnGRwWEYp. Select explicitly:
 * getConfig("devnet", { programs: DEVNET_V6_LEGACY_PROGRAMS }).
 */
export const DEVNET_V6_LEGACY_PROGRAMS: NetworkPrograms = {
  cofferPool: new PublicKey("Anqy91qJz4Z9faHD6b5bDGYoe1cqYLytPLh4w2Z4UkD1"),
  singleTokenLiquidity: new PublicKey("4Rk88MtVT6CjB5e2EPbzQ4Qs6zKtSFgVZYE79SVenVko"),
  protocolAdmin: new PublicKey("FPwMrsxYpgJsZRCTKJadP97AsNX1WwFBZwBbzTDcYmjU"),
  cofferRewards: COFFER_REWARDS_PROGRAM_ID,
};

/**
 * The live mainnet deployment: contracts v6.1. Every Coffer pool with
 * liquidity belongs to this `coffer_pool`. The program was upgraded in place
 * from v5.1, so its addresses (and the `address` fields of the vendored IDLs)
 * are the factory's original ones and the backend API lists its pools as
 * `protocolVersion: 5`. Treasury PDA B4gyhrqLzX36VEu54ShqgTkb4TpXooTdxtcmvER3d3Bg.
 */
export const MAINNET_V61_PROGRAMS: NetworkPrograms = {
  cofferPool: new PublicKey("8iQtGj9mcUfFUGaiCpPy89swC3s8YTC8FhVZWfgeZhwu"),
  singleTokenLiquidity: new PublicKey("7BpdUH1tzTSXLuQNo6YpjJ8Eagw8AkrS6cnkxiJdCFS2"),
  protocolAdmin: new PublicKey("3jiojHZbjJQ7QLMGSTjFwxVEmx4NtuRy34nLAmsJME81"),
  // Same id on mainnet and localnet (declare_id! in programs/coffer-rewards).
  cofferRewards: COFFER_REWARDS_PROGRAM_ID,
};

/** @deprecated the old name; same value as `MAINNET_V61_PROGRAMS`. */
export const MAINNET_V51_FACTORY_PROGRAMS: NetworkPrograms = MAINNET_V61_PROGRAMS;

/**
 * CLOSED, read-only: the separate v6 deployment (contracts 0.6.0),
 * `protocolVersion: 6` in the backend API and the default mainnet table of
 * SDK 2.0.0–2.2.0. Its coffer_pool and protocol_admin were closed on mainnet on
 * 2026-12-01 (tx yCjweFp4VjHmZZ8krDRXnATxHD7qAjcUxqmVdRbPA3igjbHA1sUzaACizWLmapvux4iL3spUfx7Qh7wVyYoJzqz).
 * The leftover test pool accounts still decode with
 * getConfig("mainnet", { programs: MAINNET_V6_STANDALONE_PROGRAMS }), but no
 * transaction can run on them.
 */
export const MAINNET_V6_STANDALONE_PROGRAMS: NetworkPrograms = {
  cofferPool: new PublicKey("6DhW1Ek5WLJSnFSpBBGYeVRbRiWtCXHbqyGJ6LcVZgH9"),
  singleTokenLiquidity: new PublicKey("Dh56yWNdJgmPxYosUu24cUumsEckEw56kXdPTHghLEBy"),
  protocolAdmin: new PublicKey("6VbU3f7VDmvWAtzw1ujz4FmNBtNzgS4mVQVVAP7bc6ck"),
  cofferRewards: COFFER_REWARDS_PROGRAM_ID,
};

/**
 * Default program table per network. A pool account is owned by the
 * coffer_pool that created it: the config must name that program, otherwise
 * `sync()` fails with "Pool account has an unexpected owner".
 */
export const NETWORK_PROGRAMS: Record<Network, NetworkPrograms> = {
  mainnet: MAINNET_V61_PROGRAMS,
  // SDC-7: the default devnet table is the v6.1 rc9 stand (the old v6 stand
  // Anqy… is retired; still selectable as DEVNET_V6_LEGACY_PROGRAMS).
  devnet: DEVNET_V61_PROGRAMS,
  // `anchor build` keeps the mainnet declare_ids.
  localnet: { ...MAINNET_V61_PROGRAMS },
};

/**
 * Public IDs compiled into the owner-devnet v6.1 candidate (2026-11-02).
 * Deployment, authority and live behavior remain unverified. Select explicitly:
 * getConfig("devnet", { programs: DEVNET_V61_CANDIDATE_PROGRAMS }).
 */
export const DEVNET_V61_CANDIDATE_PROGRAMS: NetworkPrograms = {
  cofferPool: new PublicKey("CVKxMeQbkZKvqSh73BMPKY5Ezq9YRJyczHeZLZLBZ3zV"),
  singleTokenLiquidity: new PublicKey("7BpdUH1tzTSXLuQNo6YpjJ8Eagw8AkrS6cnkxiJdCFS2"),
  protocolAdmin: new PublicKey("HJEiC8TghRX3k1oXkhwhsBBmeP8yyc9XBAhvL6BqP9hU"),
};

/** @deprecated the old name; same value as `DEVNET_V61_PROGRAMS`. */
export const DEVNET_V61_UPGRADED_PROGRAMS: NetworkPrograms = DEVNET_V61_PROGRAMS;

export const DEFAULT_RPC_ENDPOINT: Record<Network, string> = {
  mainnet: "https://api.mainnet-beta.solana.com",
  devnet: "https://api.devnet.solana.com",
  localnet: "http://127.0.0.1:8899",
};

/**
 * Public no-key endpoints, tried in this order. solana.drpc.org is gone since
 * 2.3.0: its free plan no longer serves Solana, and its HTTP 400 answer does
 * not trigger failover, so every call failed on the first endpoint.
 */
export const DEFAULT_RPC_ENDPOINTS: Record<Network, string[]> = {
  mainnet: [
    "https://api.mainnet-beta.solana.com",
    "https://solana-rpc.publicnode.com",
    "https://solana.api.pocket.network",
  ],
  devnet: ["https://api.devnet.solana.com"],
  localnet: ["http://127.0.0.1:8899"],
};

export const DEFAULT_RPC_TIMEOUT_MS = 2_000;

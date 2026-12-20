import { Commitment, Connection, PublicKey } from "@solana/web3.js";
import { SdkResult } from "../types/result";
import { RetryOptions } from "../utils/retry";
import { err, ok } from "../types/result";
import { toSdkError } from "../utils/errors";
import { DEFAULT_RPC_ENDPOINTS } from "../config/networks";

export interface RpcClientParams {
  endpoint?: string;
  /** Ordered endpoint list. If provided, it is used as-is. */
  endpoints?: string[];
  /** Extra endpoints appended after `endpoint`. Ignored when `endpoints` is set. */
  fallbackEndpoints?: string[];
  apiKey?: string;
  commitment?: Commitment;
  /**
   * Optional headers (e.g. for Helius/Triton auth). Sent to the primary
   * endpoint and to the caller's own fallbacks, never to the SDK's public
   * default endpoints (`DEFAULT_RPC_ENDPOINTS`, which `getConfig` appends
   * after a custom `rpcEndpoint` only with `appendPublicRpcFallbacks`):
   * credentials must not leak to a third party.
   */
  headers?: Record<string, string>;
  /** Per-endpoint timeout before the next RPC endpoint is tried. */
  timeoutMs?: number;
  /** Backoff schedule between endpoint attempts. Defaults to no delay. */
  backoffMs?: number[];
  /**
   * After this long on a fallback endpoint, the next call tries the primary
   * (`endpoints[0]`) first again instead of staying on the fallback for the
   * life of the client. Default 30 000 ms; 0 tries the primary on every call.
   */
  primaryRetryMs?: number;
  /** Test hook for injecting lightweight fake connections. */
  connectionFactory?: (endpoint: string) => Pick<
    Connection,
    "getAccountInfo" | "getMultipleAccountsInfo" | "getSlot"
  >;
}

/**
 * Thin wrapper around `@solana/web3.js` Connection with built-in retry +
 * human-readable error mapping. Every public method returns a SdkResult<T>.
 */
export class RpcClient {
  readonly endpoints: string[];
  private readonly connections: Array<Pick<
    Connection,
    "getAccountInfo" | "getMultipleAccountsInfo" | "getSlot"
  >>;
  private readonly defaultCommitment: Commitment;
  private readonly timeoutMs: number;
  private readonly backoffMs: number[];
  private readonly primaryRetryMs: number;
  private activeEndpointIndex = 0;
  /** When the client last moved off the primary (`Date.now()`). */
  private fallbackSince = 0;

  constructor(params: RpcClientParams) {
    this.defaultCommitment = params.commitment ?? "confirmed";
    this.timeoutMs = params.timeoutMs ?? 2_000;
    this.backoffMs = params.backoffMs ?? [];
    this.primaryRetryMs = Math.max(0, params.primaryRetryMs ?? 30_000);
    this.endpoints = normalizeEndpoints(params);
    if (this.endpoints.length === 0) {
      throw new Error("RpcClient requires at least one endpoint");
    }
    this.connections = this.endpoints.map((endpoint, i) =>
      params.connectionFactory
        ? params.connectionFactory(endpoint)
        : new Connection(endpoint, {
            commitment: this.defaultCommitment,
            httpHeaders: headersFor(endpoint, i, params.headers),
          })
    );
  }

  get connection(): Connection {
    return this.connections[this.activeEndpointIndex] as Connection;
  }

  call<T>(
    fn: (conn: Connection) => Promise<T>,
    retry: RetryOptions = {}
  ): Promise<SdkResult<T>> {
    return this.callWithFallback((conn) => fn(conn as Connection), retry);
  }

  getAccountInfo(
    pk: PublicKey,
    retry: RetryOptions = {}
  ): Promise<SdkResult<{ data: Buffer; owner: PublicKey; lamports: number } | null>> {
    return this.callWithFallback(async (conn) => {
      const info = await conn.getAccountInfo(pk, this.defaultCommitment);
      if (!info) return null;
      return {
        data: info.data,
        owner: info.owner,
        lamports: info.lamports,
      };
    }, retry);
  }

  getMultipleAccountsInfo(
    pks: PublicKey[],
    retry: RetryOptions = {}
  ): Promise<SdkResult<(Buffer | null)[]>> {
    return this.callWithFallback(async (conn) => {
      const infos = await conn.getMultipleAccountsInfo(pks, this.defaultCommitment);
      return infos.map((i) => (i ? i.data : null));
    }, retry);
  }

  getMultipleAccountsWithInfo(
    pks: PublicKey[],
    retry: RetryOptions = {}
  ): Promise<SdkResult<({ data: Buffer; owner: PublicKey; lamports: number } | null)[]>> {
    return this.callWithFallback(async (conn) => {
      const infos = await conn.getMultipleAccountsInfo(pks, this.defaultCommitment);
      return infos.map((i) => i ? { data: i.data, owner: i.owner, lamports: i.lamports } : null);
    }, retry);
  }

  getSlot(retry: RetryOptions = {}): Promise<SdkResult<number>> {
    return this.callWithFallback((conn) => conn.getSlot(this.defaultCommitment), retry);
  }

  private async callWithFallback<T>(
    operation: (conn: Pick<Connection, "getAccountInfo" | "getMultipleAccountsInfo" | "getSlot">) => Promise<T>,
    retry: RetryOptions = {}
  ): Promise<SdkResult<T>> {
    const attempts = Math.max(1, retry.attempts ?? this.connections.length);
    const timeoutMs = retry.timeoutMs ?? this.timeoutMs;
    const shouldRetry = retry.shouldRetry ?? defaultShouldRetry;
    let lastError: unknown;

    // Primary recovery (SDC-2): a fallback is a temporary detour, not where
    // the client lives from the first 2 s timeout on.
    if (this.activeEndpointIndex !== 0 && Date.now() - this.fallbackSince >= this.primaryRetryMs) {
      this.activeEndpointIndex = 0;
    }
    const startIndex = this.activeEndpointIndex;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const endpointIndex = (startIndex + attempt) % this.connections.length;
      try {
        const data = await withTimeout(operation(this.connections[endpointIndex]), timeoutMs);
        if (endpointIndex !== 0 && this.activeEndpointIndex === 0) this.fallbackSince = Date.now();
        this.activeEndpointIndex = endpointIndex;
        return ok(data);
      } catch (e) {
        lastError = e;
        if (!shouldRetry(e)) break;
        if (attempt < attempts - 1) {
          const delay = this.backoffMs[Math.min(attempt, this.backoffMs.length - 1)] ?? 0;
          if (delay > 0) await sleep(delay);
        }
      }
    }

    const sdkError = toSdkError(lastError);
    return err(sdkError.code, sdkError.humanMessage, lastError);
  }
}

function normalizeEndpoints(params: RpcClientParams): string[] {
  if (params.endpoints && params.endpoints.length > 0) {
    return dedupe(params.endpoints);
  }
  const primary = params.endpoint
    ? params.apiKey
      ? appendApiKey(params.endpoint, params.apiKey)
      : params.endpoint
    : undefined;
  return dedupe([primary, ...(params.fallbackEndpoints ?? [])].filter(Boolean) as string[]);
}

const PUBLIC_DEFAULT_ENDPOINTS = new Set(Object.values(DEFAULT_RPC_ENDPOINTS).flat());

/** Custom headers go to the primary and to the caller's own endpoints, never to an SDK public default (SDC-2). */
function headersFor(endpoint: string, index: number, headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  return index === 0 || !PUBLIC_DEFAULT_ENDPOINTS.has(endpoint) ? headers : undefined;
}

function dedupe(endpoints: string[]): string[] {
  return Array.from(new Set(endpoints));
}

function defaultShouldRetry(e: unknown): boolean {
  const sdkError = toSdkError(e);
  return (
    sdkError.code === "rpc_timeout" ||
    sdkError.code === "rpc_unavailable" ||
    sdkError.code === "rpc_rate_limited"
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const h = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(h);
        resolve(v);
      },
      (e) => {
        clearTimeout(h);
        reject(e);
      }
    );
  });
}

function appendApiKey(endpoint: string, apiKey: string): string {
  try {
    const u = new URL(endpoint);
    u.searchParams.set("api-key", apiKey);
    return u.toString();
  } catch {
    const sep = endpoint.includes("?") ? "&" : "?";
    return `${endpoint}${sep}api-key=${encodeURIComponent(apiKey)}`;
  }
}

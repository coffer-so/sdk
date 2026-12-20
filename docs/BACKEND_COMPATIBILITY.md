# Backend API version scope

The SDK's HTTP interface and a server deployment can have different release schedules.
This table checks **local backend-v2 branch `v5.1` at `a886497`**, not the live server.
A TypeScript return type does not prove that a route exists or validate its JSON.

| SDK methods | Checked backend coverage |
| --- | --- |
| Pool discovery, `listPoolsRaw`, `getPoolRaw`, `getPoolsByTokenPair`, token lists, transactions, platform stats | Implemented under `/api/pools` |
| `getSwapRoute` | Route exists, but this revision does not accept the SDK's `slippageBps`/`pool` options or emit `minReceived`/per-leg `minAmountOut`. The per-leg `tokenInMint` / `tokenOutMint` / `poolLayout` and the top-level `requestedAmountIn` (echo of the request's `amountIn`) come with the backend of the December 2026 security release; they are optional in `SwapRouteEntry` / `SwapRouteResponse` and absent on older backends — when present, check them against what was asked before signing |
| `getStats` | `/api/stats/:metric`; flat points, timestamps in milliseconds; `all` means 365 days and `unit` is ignored |
| `getNonce`, `verifySignature`, refresh through `setTokens` | SIWS routes implemented; signature is **base64**, not base58 |
| `getAdminPools`, `isPoolAdmin`, `renamePool` | JWT-protected pool metadata routes implemented |
| `getPortfolioSummary/Exposure/History/Pools/PoolHistory` | JWT-protected portfolio routes implemented |
| Leaderboard methods and referral methods | Implemented; XP is processed in three-hour jobs |
| `getTxChallenge`, `verifyTransaction` | No matching `/api/auth/tx-challenge` or `/api/auth/verify-tx` controller in this revision |
| `getTokenPrices` | No matching `/api/prices` controller |
| `getTokenPairChart` | No matching `/api/tokens/pair-chart` controller |
| `updatePoolSettings` | No matching pool `/settings` controller |
| `getPortfolioChart/Activity/Holdings/Positions` | No matching portfolio v2 controllers |
| Campaign methods | No matching campaign controllers |
| Snapshot methods (`getLeaderboardEpochSnapshot`, `getLeaderboardEpochUser`, `getCampaignHistory`, `getCampaignSnapshotTop`, `getCampaignSnapshotUser`) | No matching controllers in this revision — they need the backend that ships `XpEpochSnapshot`/`CampaignSnapshot` (September 2026); see [XP_SNAPSHOTS.md](XP_SNAPSHOTS.md) |
| Pool campaign methods (`getPoolCampaigns`, `getPoolCampaignInfo`, `getPoolCampaignLeaderboard`, `getMyPoolCampaign`) | No matching `/api/campaign/pools*` controllers in this revision — they need the backend that ships pool campaigns (December 2026, `src/campaign/pool-cup/`); an older backend answers 404. See [POOL_CAMPAIGNS.md](POOL_CAMPAIGNS.md) |
| `recordAttributionLanding`, `claimAttribution` | No matching `/api/attribution/*` controllers in this revision — they need the backend that ships the attribution module (November 2026); browser-side anonId, cookie and beacon logic is described in the backend's `docs/ATTRIBUTION.md`, not in the SDK |
| Profile methods (`getPublicProfile`, `getProfileCards`, `getMyProfile`, `updateMyProfile`, `setUsername`, `uploadAvatar`, `removeAvatar`) and the optional `profile` card on leaderboard, epoch/campaign snapshot, campaign top, referral and pool-transaction rows | No matching `/api/profiles/*` and `/api/profile/me*` controllers in this revision, and its rows carry no `profile` — they need the backend that ships the profile module (November 2026); these routes answer flat JSON; see [PROFILE.md](PROFILE.md) |
| `uploadPoolImage`, `removePoolImage`; `additionalUrl` in `updatePoolSettings` / `createPool`; `imageUrl` / `additionalUrl` on pool objects, `AdminPoolEntry` and `pool` of portfolio v2 positions / activity | No matching `/api/pools/admin/:address/image` routes or fields in this revision — they need the backend that ships pool images (November 2026; the same release makes `renamePool` accept only 1–12 English letters and digits); the image routes answer `{ success, data }`, unwrapped by the SDK; see [POOL_ADMIN.md](POOL_ADMIN.md) |
| LP token metadata methods (`createLpMetadataDraft`, `getLpMetadata`, `updateLpMetadata`, `updateLpName`, `updateLpSymbol`, `updateLpDescription`, `updateLpWebsite`, `uploadLpImage`, `removeLpImage`); optional `poolName` in `CreatePoolBody`; `lpToken` / `lpSymbol` on `AdminPoolEntry` and `lpToken` / `lpSymbol` / `lpOnchainUri` / `lpMetadataUri` on pool objects; `symbol` (next to `name`) and `poolSymbol` (next to `poolName`) on the pool references of portfolio v2, chart markers, campaigns, swap-route legs, holdings sources and rewards | No matching `/api/pools/lp-metadata/drafts`, `/api/pools/:address/lp-metadata` or `/api/pools/admin/:address/lp-metadata*` routes or fields in this revision — they need the backend that ships LP token metadata (December 2026: table `LpTokenMetadata`, public JSON at `<PUBLIC_API_URL>/lp/<lpMint>.json`). An older backend answers 404 on those routes, omits the new fields (read them as null) and requires `poolName` in `createPool`. The routes answer `{ success, data }`, unwrapped by the SDK; a failure keeps the JSON body in `error.cause.body` and its `code` (`LpMetadataErrorCode`) in `error.cause.code`. On that backend `renamePool`, `uploadPoolImage`, `removePoolImage` and the `description` / `additionalUrl` of `updatePoolSettings` keep working (they write the same fields) but are deprecated. A pool created through the app must call `createLpMetadataDraft` before signing and check the answer with `assertLpMetadataUri`; see [POOL_ADMIN.md](POOL_ADMIN.md) |
| `getPoolChart` with `metric: "lpPrice"` | No matching `/api/pools/:address/chart` controller in this revision (the route ships September 2026), so every `getPoolChart` call is a 404; a backend that has the route but not the LP price series (November 2026) answers 400 on `metric=lpPrice`. The route answers `{ success, data }`; since the December 2026 security release `getPoolChart` and `getPoolTokenChart` unwrap it (`res.data.points`, `res.data.tokens`), pass an already flat body through, and answer `backend_invalid_response` for a body that is not a JSON object — code that unwrapped `res.data.data` itself must read `res.data`; see [POOL_CHART.md](POOL_CHART.md) |
| Public portfolio methods (`getPublicPortfolioChart`, `getPublicPortfolioActivity`, `getPublicPortfolioHoldings`, `getPublicPortfolioPositions`) and `getPublicProfile` by username (`alice`, `@alice`) | No matching `/api/profiles/:ref/portfolio/{chart,activity,holdings,positions}` controllers in this revision — they need the backend that ships the public portfolio (November 2026, a later release than the profile module). On a backend with the profile module alone the four routes are a 404 for any `ref`, an address included, and `/api/profiles/:address` takes only an address (a username is a 400). The routes answer flat JSON; the chart answers 503 with `Retry-After: 2` when too many are being built at once — `getPublicPortfolioChart` re-sends it twice, 2 s apart (a schedule of its own; the header is not read). The chart (`pnl` / `il`) and the activity route answer 422 when the answer is not in the backend's cache and the wallet has more than 200 withdrawals and LP transfers — final, not re-sent; see [PROFILE.md](PROFILE.md) and [PORTFOLIO_V2.md](PORTFOLIO_V2.md) |
| Rewards methods (`getRewardBoosts`, `getRewardCampaigns`, `getWalletRewards`, `requestRewardVoucher`) and the optional `boost` / `boostAprPct` on pool objects, `AdminPoolEntry` and `boostAprPct` on portfolio v2 positions (SDK 1.5.0) | No matching `/api/rewards/*` controllers or fields in this revision — they need the backend that ships the rewards module (branch `feature/boosted-apy`, November 2026; off by default with `REWARDS_ENABLED=false`, when the GET routes answer empty lists, the voucher route 503 and every pool `boost: null, boostAprPct: null`). The routes answer flat JSON; error bodies are `{ success: false, error, code? }` (the voucher route sets `code` except on 400 and 429), read with `getRewardsApiError`, which recognises every code in `REWARD_VOUCHER_ERROR_CODES` (the voucher, boost and pool admin codes the backend's rewards module answers; before the December 2026 security release only the 8 voucher codes were recognised and the pool admin ones read as `null`). `requestRewardVoucher` retries only transport errors and timeouts. See [REWARDS.md](REWARDS.md) and the backend's `docs/BOOSTS.md` |
| Pool admins' boosts (`getPoolAdminBoosts`, `getPoolAdminCampaignParams`, `registerPoolAdminCampaign`, `getPoolAdminCampaigns`, `refreshPoolAdminCampaign`, `previewPoolAdminBoost`, `createPoolAdminBoost`, `updatePoolAdminBoost`, `stopPoolAdminBoost`, `cancelPoolAdminBoost`), the voucher's `domain` / `expiresAt` / `windowResetsAt`, `PoolBoostItem.uncapped` / `paused` / `sponsor` (SDK 2.0.0) | `/api/pools/admin/:address/boosts/*` (JWT of the pool's on-chain admin) and voucher V2 come with the backend of contracts rc9 (`feature/boosted-apy`, November 2026), `REWARDS_POOL_ADMIN_ENABLED` (default on with the module). An older backend answers 404 on those routes and a V1 voucher (129-byte message), which `parseRewardVoucher` 2.0.0 refuses — 2.0.0 claims need the rc9 backend and program. See [REWARDS.md](REWARDS.md) §5 and the backend's `docs/BOOSTS.md` §9 |

Construct the client with `new CofferBackendClient({ apiEndpoint })`. Its optional
`apiKey` initializes Bearer authorization, not a global `X-Coffer-Api-Key` header.
Public discovery reads have no such global key requirement in the checked source.
Wallet JWT, internal admin keys and Layer3 integration keys serve separate roles.

HTTP failures are classified by status, not by message text (since 1.4.6): a
rejected `fetch` with no answer (including a CORS-blocked response) or a
response body that broke off, and HTTP 5xx are `backend_unavailable`, 429 is
`rpc_rate_limited`, every other status is `unknown` with `cause.status` set
and `humanMessage` = `"METHOD path → HTTP nnn statusText"`. A `fetch` the
runtime refused to send (invalid URL or header value) is `unknown` with the
original message and a non-JSON 2xx body is `backend_invalid_response`; both
are final. Reads (GET), PUTs and the POSTs documented as idempotent
(`joinCampaign`, `recordAttributionLanding`, `createLpMetadataDraft`, the
image/avatar removals, `refreshPoolAdminCampaign`, `previewPoolAdminBoost`)
retry transport errors, timeouts, 429 and 5xx (3 attempts). Every other POST
and DELETE (`createPool`, `bindReferral`, `registerPoolAdminCampaign`,
`createPoolAdminBoost`, `updatePoolAdminBoost`, `stopPoolAdminBoost`,
`cancelPoolAdminBoost`, the generic `post`) is re-sent only after a 429:
after a timeout, a lost answer or a 5xx the server may already have applied
it, so the error is returned and the caller reads the state back before
sending again (since the December 2026 security release; before it they were
re-sent up to three times, which could duplicate a write or turn its success
into a 409). `claimAttribution` and `requestRewardVoucher` retry only
transport errors and timeouts, `verifySignature`/`verifyTransaction` only 429
(single-use nonce, consumed before the signature check, so a 5xx may come
after it is gone). A timed-out attempt is aborted (`AbortSignal`) before the
next one starts. Attempts are 200 ms and 500 ms apart; `getPublicPortfolioChart`
alone waits 2 s both times. Path parameters are percent-encoded; a numeric
id (epoch, campaign, boost) that is not a non-negative safe integer and a
body `JSON.stringify` refuses (a `bigint`, a cycle) are `invalid_input`
without a request. A 401 triggers one refresh via `/api/auth/refresh`,
detected by `cause.status === 401`; only a 400/401 from the refresh clears
the tokens and calls `onAuthExpired`, a refresh with no answer keeps them. For browser calls the
page origin must be in the backend's `CORS_ORIGINS`; otherwise every response
reads as `backend_unavailable`.

Most pool routes return a `{ success, data }` envelope; paginated pool lists also
include `hasMore` and `totalCount`. `listPools` follows every page and maps
each row (entity names `poolAddress` / `mintAddress` / percent `weight`) to
`PoolSummary`; `getPool` unwraps and maps the same way; an older backend's
flat answer is taken as is and a row that cannot be mapped is a
`parse_failure`. `listPoolsRaw` returns the page envelope as is and
`getPoolRaw` the unwrapped entity, for callers that need every field.
Statistics and leaderboard list routes can return flat JSON. Do not assume one
response envelope for all generic HTTP calls.

The checked router uses its own surrounding reserve/fee logic around
`calcOutGivenIn`, not `CofferPoolClient.quoteSwap`. It still subtracts protocol
fees from v5 actual output balances, uses indexed fee metadata and omits the
current sell-off/surge path. Re-sync and quote proposed legs with the current
SDK before deriving signed output floors; server estimates are not executable
v5 guarantees. Source findings here do not establish the behavior of another
backend deployment.

Other backend guides describe SDK-declared interface shapes. For methods absent
from this source revision, treat those shapes as the integration contract for a
server that implements them, rather than evidence of current runtime support.

## v6 indexing (separate backend task)

The backend indexer was written against the v5 event set. v6 (this SDK) adds
fields and one event the indexer must learn before v6 pools are indexed:

- `Swap.transfer_fee_in` / `transfer_fee_out` — the vault received
  `amount_in − transfer_fee_in`; the user received `amount_out − transfer_fee_out`.
  Volume/TVL accounting that reads `amount_in`/`amount_out` as vault deltas is
  off by the fees on Token-2022 fee mints.
- `SingleTokenDepositDirect` (planned zap) replaces `SingleTokenDeposit`
  (helper route): no helper PDA, `dust_remaining` stays in the user's accounts,
  `deposited_amounts` are measured join debits. v6.1 (T11) re-cut it again as
  `SingleTokenDepositDirectV2` and retired `SingleTokenDeposit`; the v6.1
  event set and the backend column mapping are in [EVENTS.md](EVENTS.md).
- `PoolInitialized.pool_id`, `RangeManagerConfigSet.old/new_min_concentration_factor_bps`.

Pricing and APY code that replays `calc_out_given_in` must switch to the v6
math (`simulateSwap`) once v6 is deployed: equal-weight swaps and join/exit
rounding differ from v5 at the raw-unit level.

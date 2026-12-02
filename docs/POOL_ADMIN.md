# Pool Admin — SDK Integration Guide

## Overview

Pool admins can manage their pools through authenticated SDK methods.
Admin status is determined by the on-chain `poolAdmin` field, which is
synced into the backend. This guide covers off-chain metadata administration,
not protocol-admin transaction signing; see [contract compatibility](CONTRACT_COMPATIBILITY.md).
The checked backend revision is `v5.1@a886497`; its pool settings route is absent
although the SDK exposes `updatePoolSettings`. See [backend scope](BACKEND_COMPATIBILITY.md).
The pool image (`uploadPoolImage` / `removePoolImage`, since 1.4.7), the
`additionalUrl` field and the rename rule below need the backend that ships
pool images (November 2026); its own guide is the backend's `docs/POOL_SETTINGS.md`.

**LP token metadata (backend of December 2026).** On that backend a pool's
public identity — name, ticker, description, link and image — is its LP
token's metadata: the backend keeps it and serves it as JSON at
`<backend public URL>/lp/<lpMint>.json`. The methods are in
[LP Token Metadata](#lp-token-metadata) below; the backend's own guide is its
`docs/LP_METADATA.md`. `renamePool`, `uploadPoolImage`, `removePoolImage` and
the `description` / `additionalUrl` of `updatePoolSettings` keep working there
and write the same fields, but are deprecated in favour of the LP methods.

All methods require authentication — call `client.setTokens()` first
(see `docs/SIWS.md`); `getLpMetadata` alone is public.

## LP Token Metadata

Needs the backend with LP metadata (December 2026); an older backend answers
404 on these routes. Every method answers the full `LpMetadataView`
(unwrapped from `{ success, data }`).

### What is locked

The on-chain metadata of a v6.1 LP mint (name ≤ 32 bytes, symbol ≤ 10, uri
≤ 200) can never be changed by anyone once the pool exists. So:

- `nameLocked: true` (the mint carries on-chain metadata — every pool created
  since v6.1): name and symbol are the on-chain values; changing either is a
  409 `lp_name_locked`. Description, link and image stay editable.
- `nameLocked: false` (a classic SPL Token LP mint of an older pool):
  everything is editable.
- `usedByWallets: true` when the mint's on-chain `uri` is the backend's JSON:
  wallets and explorers show its image, description and link. Otherwise the
  fields show in Coffer only. Wallets always take name and symbol from the
  chain.
- `locked: true` (moderation): every edit answers 403 `lp_metadata_locked`
  until moderation unlocks it — show the forms read-only.
- A pool whose on-chain name or ticker breaks the backend's rules (created
  with the SDK or CLI and its own values) is registered **hidden**: left out
  of the public lists (`hidden` / `hiddenReason` on `getAdminPools`), still
  reachable by address. The rules below are the backend's; the chain accepts
  more, so check them before signing.

### Creating a Pool: the Draft Comes First

The uri must be known before the create-pool transaction is signed, so the
metadata is saved as a draft first:

```ts
import { randomPoolId, derivePoolPda, deriveLpMint, assertLpMetadataUri } from "@coffer_so/sdk";

// 1. Addresses first, locally: the same poolId goes into the transaction
const poolId = randomPoolId();
const [pool] = derivePoolPda(programId, config, poolId);
const [lpMint] = deriveLpMint(programId, pool);

// 2. Save the metadata (the image may go here too)
const draft = await client.createLpMetadataDraft({
  poolAddress: pool.toBase58(),
  name,          // "Degen Desk Index"
  symbol,        // "DESK"
  description,   // optional
  website,       // optional
  image,         // optional data URL, as in uploadLpImage
});
if (!draft.ok) throw draft.error; // never sign without a checked uri

// 3. Check the uri against the locally derived mint, then put it on chain
assertLpMetadataUri(draft.data.uri, lpMint);
const lpMetadata = { name, symbol, uri: draft.data.uri }; // the same name and symbol
// buildAtomicDeploy({ …, poolId, lpMetadata }) → sign → send

// 4. Register: the backend activates the draft
await client.createPool<unknown>({ poolAddress: pool.toBase58() });
```

- `assertLpMetadataUri` throws unless the uri passes the on-chain rule, is
  `https://` and its path ends with `/lp/<lpMint>.json`.
- Creating a pool with your own uri (SDK / CLI, without the backend's draft):
  use `https://`. The program also accepts `ipfs://` and `ar://`, but indexers
  such as Helius DAS fetch http(s) only — such a token would show no image or
  description. Name and ticker are on chain either way; wallets show those. Derive `lpMint` locally: then a wrong
  answer can never go on chain.
- The draft is not public: anyone can sign in, and nothing proves who will
  create a pool before its transaction lands. The first fetch of `uri` after
  the mint exists (an indexer reads it right away) checks the chain and, the
  pool's admin being the draft's wallet, serves it as the pool's metadata.
  `createPool` and the backend's sweep (every 10 minutes) do the same.
- Send the draft right before signing, while the pool does not exist yet: a
  draft for an address that already holds an account is a 409
  `lp_pool_exists` (register that pool instead). One whose pool does not
  appear within 2 hours of its creation is dropped (re-sending updates it but
  does not extend that). A 4th open draft of a wallet settles its oldest one,
  so a retry with a new `poolId` is not refused. Drafts hold no ticker: only
  active pools do.
- `draft.data.imageDeferred === true` (rare: the backend's draft images are at
  capacity): the draft was saved without its image — call `uploadLpImage`
  after `createPool`.
- `poolName` is optional in `CreatePoolBody` on this backend: the name comes
  from the mint. The draft's description, link and image win over the ones in
  the registration body.

### Field Rules

| field | rule |
| --- | --- |
| `name` | on-chain rule (`isValidLpName`: 1–32 bytes, no leading or trailing whitespace) and: Latin letters, digits, spaces and `. , ! ? ( ) ' : ; % + & / -` only; no links, domain-shaped words, `@` or `#`; not the name of a major token or of Coffer (Solana, USD Coin, Coffer LP, …). Names may repeat |
| `symbol` | 1–10 of `[A-Za-z0-9._-]` (`isValidLpSymbol`), compared in upper case without `.`, `_`, `-`; not domain-shaped (`claim.gg`; `USDC.e` is fine): not reserved (majors, stablecoins, LSTs, Coffer names, also look-alikes and variants such as `U5DC`, `USDC1`, `SOLLP`) or a listed token's ticker (409 `lp_symbol_reserved`); not held by a visible pool of another admin, look-alikes included (`DE5K` ~ `DESK`; 409 `lp_symbol_taken`) — your own pool's ticker is fine, unless moderation took that pool down |
| `description` | up to 280 characters after trim: letters of any script, digits, spaces and `. , ! ? ( ) ' : ; % + & / - – —`; no links, domains, `@handles` or `#` |
| `website` | as `additionalUrl` in settings: one absolute `https://` URL, at most 200 characters, not a punycode (`xn--`) domain |
| `twitter`, `telegram`, `discord` | exactly a profile or invite: `https://x.com/<handle>` (or twitter.com), `https://t.me/<channel>` / `https://t.me/+<invite>` (or telegram.me), `https://discord.gg/<code>` / `https://discord.com/invite/<code>` |
| `image` | as the pool image: PNG, JPEG or WebP, at most 512 KB decoded, stored as a 400×400 WebP. A pool created before LP metadata may show the image of its token's own JSON, carried over as a link; the next upload or removal replaces it |

### Editing

```ts
// Several fields at once: absent = unchanged, "" or null clears description and the links
await client.updateLpMetadata(poolAddress, { description: "Blue chips", website: null, twitter: "https://x.com/coffer_so" });

// One field each
await client.updateLpName(poolAddress, "Degen Desk Index");  // 409 lp_name_locked when nameLocked
await client.updateLpSymbol(poolAddress, "DESK");            // 409 lp_name_locked when nameLocked
await client.updateLpDescription(poolAddress, null);
await client.updateLpWebsite(poolAddress, "https://coffer.so");
await client.updateLpTwitter(poolAddress, "https://x.com/coffer_so");
await client.updateLpTelegram(poolAddress, "https://t.me/coffer_so");
await client.updateLpDiscord(poolAddress, null);
await client.uploadLpImage(poolAddress, image);
await client.removeLpImage(poolAddress);

// Public read with the JSON document as served; the social links are here (not in lpToken)
const meta = await client.getLpMetadata(poolAddress); // 404: no active metadata
```

Pool admin only (the edits). The backend writes the metadata, its JSON and the
pool's mirror fields (`poolName`, `description`, `imageUrl`, `additionalUrl`)
together. Wallets that use the JSON pick an edit up later (Phantom about an
hour, Helius DAS at the next deposit or withdrawal).

### Errors

A failure keeps the backend's JSON body in `res.error.cause.body` and its
`code` in `res.error.cause.code`:

```ts
const res = await client.updateLpSymbol(poolAddress, "SOL");
if (!res.ok) {
  const cause = res.error.cause as { status?: number; code?: string } | undefined;
  if (cause?.code === "lp_symbol_reserved") {
    // pick another ticker
  }
}
```

| status | `code` | when |
| --- | --- | --- |
| 400 | — | a field breaks its rule |
| 403 / 404 | — | not the pool admin (read from chain) / the pool is not registered (`getLpMetadata`: no active metadata) |
| 403 | `lp_metadata_locked` | moderation locked this pool's metadata |
| 409 | `lp_metadata_exists` | draft: the pool is registered already or has metadata |
| 409 | `lp_draft_owned` | draft: another wallet's draft for this pool |
| 409 | `lp_pool_exists` | draft: an account already sits at this pool address — register it instead |
| 409 | `lp_symbol_taken` | a visible pool of another admin has this ticker |
| 409 | `lp_symbol_reserved` | a reserved ticker or a listed token's |
| 409 | `lp_name_locked` | name or symbol change while `nameLocked` |
| 413 / 422 | — | image: over 512 KB / not a PNG, JPEG or WebP, damaged or over 2048×2048 px |
| 422 | `lp_metadata_unavailable` | draft: this backend does not run v6.1 |
| 429 | — | draft: 20 requests per wallet per hour; edits: 30 per pool in 10 minutes; images: 20 per pool in 10 minutes |
| 503 | `lp_metadata_not_ready` | draft: the backend's program check is still running or the chain could not be read — send again in a few seconds |
| 503 | `lp_metadata_misconfigured` | draft: the backend's public URL is not https (a misconfigured stand) |
| 503 | — | image: the encoder is busy; edits: the pool admin could not be read from chain just now — send again |

The writes are idempotent and use the default retry policy (network
failures, timeouts, 429 and 5xx; up to 3 attempts).

## Methods

### Check Which Pools You Admin

```ts
const res = await client.getAdminPools();
if (res.ok) {
  for (const pool of res.data.pools) {
    console.log(`${pool.poolName} (${pool.poolAddress})`);
    console.log(`  TVL: $${pool.tvlUsd}, APY: ${pool.apy}%`);
    console.log(`  Tokens: ${pool.tokens.map(t => t.ticker).join(", ")}`);
  }
}
```

Returns all pools where your wallet is the on-chain admin. Empty array
if you don't admin any pools.

### Check Admin Status for a Specific Pool

```ts
const res = await client.isPoolAdmin("HGbQ74sgfvyhyEBgPwtKBge2HFcnZbHXTCSA2QdBTHA3");
if (res.ok) {
  console.log(res.data.isAdmin ? "You are the admin" : "Not admin");
}
```

### Rename a Pool

Deprecated on the backend with LP metadata: use `updateLpName`. The route
keeps working there and changes the same name (a 409 `lp_name_locked` when
`lpToken.nameLocked`).

```ts
const res = await client.renamePool(
  "HGbQ74sgfvyhyEBgPwtKBge2HFcnZbHXTCSA2QdBTHA3",
  "My Awesome Pool",
);
if (res.ok) {
  console.log(`Renamed to: ${res.data.name}`);
} else {
  // Possible errors (HTTP status in res.error.cause.status):
  // - 401: not authenticated
  // - 403: not the admin of this pool
  // - 404: pool not found
  // - 400: invalid name (empty, over 12 characters, anything but English letters and digits)
  console.error(res.error.humanMessage);
}
```

A rename follows the rule of pool creation: **1–12 English letters and
digits** (`/^[a-zA-Z0-9]+$/`), not trimmed — a space is a 400. Give the
rename input the validation of the create form. A longer name saved earlier
stays until it is renamed. (Backends before November 2026 accepted 2–64
characters of any kind.) The answer calls the field `name`; the pool reads
call it `poolName`.

### Update Pool Settings

On the backend with LP metadata `description` and `additionalUrl` are
deprecated here — use `updateLpDescription` / `updateLpWebsite` (or
`updateLpMetadata`); they keep working and write the same fields.
`baseAssetMint` stays a setting of this method.

```ts
// baseAssetMint is not sent, so it stays
const res = await client.updatePoolSettings<{ success: true; data: unknown }>(
  poolAddress,
  { description: "Blue chips, equal weights", additionalUrl: "https://x.com/coffer_so" },
);
if (res.ok) {
  const pool = res.data.data; // the pool object with its tokens, base asset first
}
```

Any of `baseAssetMint`, `description`, `additionalUrl`: **absent =
unchanged, `""` = clear** (returned as `null`). Never send `null` for "no
change": `null` clears a field exactly like `""` — the description, the
link and the base asset alike. This method does not unwrap the answer — `T`
is the whole `{ success, data: <pool> }`.

- `baseAssetMint` — one of the pool's token mints; that token is listed
  first. Any other value is a 400, like every refused value here (backends
  before November 2026 answered 403 for a mint outside the pool, and for
  `null`).
- `description` — up to 280 characters on one line: letters, digits, spaces
  and `. , ! ? ( ) ' : ; % + - – — / # @`. Trimmed by the backend before it
  is checked, so the 280 count what is stored; a blank one is stored as
  none. (Backends before November 2026 counted the 280 as sent — trim
  it yourself to be safe with both.)
- `additionalUrl` — one link of the admin's choice (X account, site, …): an
  absolute `https://` URL of at most 200 characters, a host with a TLD (no
  IP address), no `user:password@`, spaces, quotes or non-ASCII. Send
  `new URL(input).href`; local check of that value:
  `/^https:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&()*+,;=%]+$/`.

A value that breaks these rules is a 400; a 403 from this method means
only "not the pool admin". `additionalUrl` is user-supplied
and not moderated: render it as an external link
(`target="_blank" rel="noopener noreferrer nofollow"`), show its host, never
present it as official.

### Pool Image

Deprecated on the backend with LP metadata: use `uploadLpImage` /
`removeLpImage` (they answer the `LpMetadataView` with `image`). These routes
keep working there and set the same image.

Cropping is the app's job; the upload contract is the one of the profile
avatar (see [Public profiles](PROFILE.md), "Avatar" — the same canvas →
blob → data URL steps and the same `blob.size <= 512 * 1024` check).

```ts
// image: "data:image/jpeg;base64,…" from FileReader.readAsDataURL(blob); bare base64 works too
const res = await client.uploadPoolImage(poolAddress, image);
if (res.ok) {
  console.log(res.data.imageUrl); // new public URL of a 400×400 WebP
}

await client.removePoolImage(poolAddress); // idempotent; imageUrl: null
```

- Input: PNG, JPEG or WebP, up to 512 KB decoded and 2048×2048 px. Stored as
  a 400×400 WebP, centre-cropped, metadata stripped.
- `imageUrl` is opaque and cacheable — never build or parse it. It changes
  with every new image and the previous URL stops working; the same image
  gives the same URL.
- The answer is `{ poolAddress, imageUrl }`, not the pool object: put the
  `imageUrl` into the cached pool or invalidate the pool queries.
- `imageUrl: null` → compose the picture from the token icons, and do the
  same in `<img onError>`: a cached list may still hold a replaced URL.
- `imageUrl` is never sent as a string — only the upload sets it.

| status | when (`uploadPoolImage`, `removePoolImage`) |
| --- | --- |
| 400 | `image` missing, empty or not valid base64 |
| 403 / 404 | not the pool admin / the pool is not registered |
| 413 | the image is over 512 KB decoded |
| 422 | not a PNG / JPEG / WebP, a damaged file or one over 2048×2048 px |
| 429 | more than 20 image requests (uploads and removals) for one pool in 10 minutes |
| 503 | the image encoder is busy or unavailable; the SDK re-sends by itself |

### Creating a Pool: Two Requests

The flow of backends before LP metadata. On the backend with LP metadata
save the draft first — see [Creating a Pool: the Draft Comes First](#creating-a-pool-the-draft-comes-first).

```ts
// 1. Register — the body may carry additionalUrl next to description
const body: CreatePoolBody = { poolAddress, poolName, description, additionalUrl };
const created = await client.createPool<unknown>(body);

// 2. If an image was chosen — right after the registration succeeded
if (created.ok && image) {
  const uploaded = await client.uploadPoolImage(poolAddress, image);
  // Not fatal: on failure the pool stays registered without an image and
  // the admin page offers the same control.
}
```

Whoever registers a pool is its admin at once, so the upload needs no wait.
The image never goes into the registration body (that route is limited to
10 KB). Validate `additionalUrl` before the on-chain transaction: a link the
backend refuses is a 400 for the whole registration — drop the field and
register again, the admin can set the link later in settings. The optional
`baseAssetMint` (absent or `""` = none) must be one of the pool's token
mints: any other value is a 400 as well (on backends before November 2026
a mint outside the pool was a 403, and `""` was refused with a 400). The
description is trimmed before its 280 characters are counted, as in settings.

### Where the Fields Come Back

| SDK method | fields |
| --- | --- |
| `listPoolsRaw`, `getPoolRaw`, `getPoolsByTokenPair`, `getPortfolio`; the answers of `createPool` and `updatePoolSettings` | `imageUrl`, `additionalUrl` on the pool object, next to `description` (these methods are untyped — add both to your pool type) |
| `getAdminPools` | `AdminPoolEntry.imageUrl`, `AdminPoolEntry.additionalUrl` |
| `getPortfolioPositions`, `getPortfolioActivity` | `pool.imageUrl` only |

`null` when unset; read a missing key as `null` too. Name-only references
(swap-route legs, holdings sources, chart markers, campaign pools) carry
neither field — load the pool by its address.

On the backend with LP metadata (December 2026):

| SDK method | fields |
| --- | --- |
| the untyped pool objects above; the answers of `createPool` and `updatePoolSettings` | `lpToken` (`LpTokenView` or null), `lpSymbol`, `lpOnchainUri`, `lpMetadataUri` |
| `getAdminPools` | `AdminPoolEntry.lpToken`, `AdminPoolEntry.lpSymbol` |
| `getPortfolioPositions`, `getPortfolioActivity`, `getPortfolioChart` markers, campaign pools | `pool.symbol` / `CampaignPoolRef.symbol` next to `name` |
| `getSwapRoute` legs, `getPortfolioPools`, `getPortfolioHoldings` sources, `getRewardBoosts`, `getWalletRewards` boosts | `poolSymbol` next to `poolName` |

The flat `poolName`, `description`, `imageUrl` and `additionalUrl` stay as
mirrors of `lpToken.name`, `description`, `image` and `website`. The symbol
fields are null while a pool has no LP metadata; read a missing key as null.

## Error Handling

All admin methods return `SdkResult<T>`. Non-admin users get a clear
`403` error — the SDK won't throw, it returns `{ ok: false, error }`.
A 403 from these methods means nothing else: a refused value (a name, a
description, a link, a base asset that is not a token of the pool) is a 400.
The writes here (`renamePool`, `updatePoolSettings`, `uploadPoolImage`,
`removePoolImage`) are idempotent and use the default retry policy (up to 3
attempts on a network failure, a timeout, 429 and 5xx) — add no retries of
your own.

```ts
const res = await client.renamePool(poolAddress, newName);
if (!res.ok) {
  // Match the HTTP status, not "403" in humanMessage: the message contains
  // the request path with the pool address, which may itself contain "403".
  if ((res.error.cause as { status?: number } | undefined)?.status === 403) {
    // User is not the admin of this pool
  }
}
```

## API Reference

### `client.getAdminPools()`
Get pools where you are the on-chain admin. Requires auth.
**Returns:** `SdkResult<{ pools: AdminPoolEntry[] }>`

### `client.isPoolAdmin(poolAddress)`
Check if you are the admin of a specific pool. Requires auth.
**Returns:** `SdkResult<{ poolAddress: string; isAdmin: boolean }>`

### `client.createLpMetadataDraft(body: LpMetadataDraftBody)`
Save the LP token metadata of a pool about to be created, before signing.
Requires auth. **Returns:** `SdkResult<LpMetadataView>` (`status: "draft"`)

### `client.getLpMetadata(poolAddress)`
The pool's active LP token metadata with the JSON document. Public.
**Returns:** `SdkResult<LpMetadataView>`

### `client.updateLpMetadata(poolAddress, patch: LpMetadataPatch)`
### `client.updateLpName(poolAddress, name)` / `updateLpSymbol(poolAddress, symbol)`
### `client.updateLpDescription(poolAddress, description | null)` / `updateLpWebsite(poolAddress, website | null)`
### `client.updateLpTwitter(poolAddress, url | null)` / `updateLpTelegram(…)` / `updateLpDiscord(…)`
### `client.uploadLpImage(poolAddress, image)` / `removeLpImage(poolAddress)`
Edit the LP token metadata. Requires auth + admin status.
**Returns:** `SdkResult<LpMetadataView>`

### `assertLpMetadataUri(uri, lpMint)`
Throws unless `uri` passes the on-chain rule and its path ends with
`/lp/<lpMint>.json`. Call it on the draft's `uri` with the locally derived LP
mint before signing.

### `client.renamePool(poolAddress, name)` — deprecated, use `updateLpName`
Rename a pool you admin. Requires auth + admin status.
**Returns:** `SdkResult<{ poolAddress: string; name: string; updated: true }>`

### `client.updatePoolSettings<T>(poolAddress, settings: UpdatePoolSettingsBody)`
Update base asset, description, additional link (the last two deprecated: use
`updateLpDescription` / `updateLpWebsite`). Requires auth + admin status.
**Returns:** `SdkResult<T>` — the backend's `{ success, data: <pool> }` as is

### `client.uploadPoolImage(poolAddress, image)` — deprecated, use `uploadLpImage`
Upload the pool image as base64 or a data URL. Requires auth + admin status.
**Returns:** `SdkResult<PoolImageResponse>`

### `client.removePoolImage(poolAddress)` — deprecated, use `removeLpImage`
Remove the pool image. Requires auth + admin status.
**Returns:** `SdkResult<PoolImageResponse>` with `imageUrl: null`

## Types

```ts
interface AdminPoolEntry {
  poolAddress: string;
  poolName: string;
  baseAssetMint: string | null;
  description: string | null;
  imageUrl?: string | null;       // since 1.4.7; null = compose from the token icons
  additionalUrl?: string | null;  // since 1.4.7; user-supplied https link
  lpToken?: LpTokenView | null;   // backend with LP metadata; null = none yet
  lpSymbol?: string | null;       // backend with LP metadata
  tvlUsd: number;
  apy: number;
  volume24h: number;
  swapFee: number;
  poolEnabled: boolean;
  swapsEnabled: boolean;
  tokens: Array<{
    mintAddress: string;
    ticker: string;
    imageUrl: string | null;
  }>;
}

interface UpdatePoolSettingsBody {
  baseAssetMint?: string;   // "" clears it; a mint outside the pool is a 400
  description?: string;     // deprecated (updateLpDescription); "" clears it; trimmed, then up to 280 characters
  additionalUrl?: string;   // deprecated (updateLpWebsite); since 1.4.7; "" clears it
}

interface CreatePoolBody {
  poolAddress: string;
  poolName?: string;        // 1–12 English letters and digits; optional on the backend with LP metadata
  baseAssetMint?: string;   // absent or "" = none; a mint outside the pool is a 400
  description?: string;     // trimmed, then up to 280 characters
  additionalUrl?: string;   // since 1.4.7
  protocolVersion?: number; // 5 or 6
}

interface PoolImageResponse {
  poolAddress: string;
  imageUrl: string | null;  // null after a removal
}

interface LpTokenView {
  mint: string;               // LP mint
  uri: string;                // <backend public URL>/lp/<mint>.json
  onchainUri: string | null;  // the mint's on-chain uri; null = no on-chain metadata
  usedByWallets: boolean;     // onchainUri === uri
  nameLocked: boolean;        // name and symbol fixed on chain
  name: string;
  symbol: string;
  description: string | null;
  image: string | null;       // opaque URL; null = compose from the token icons
  website: string | null;     // user-supplied https link
}

interface LpMetadataView extends Omit<LpTokenView, "mint"> {
  poolAddress: string;
  lpMint: string;
  status: "draft" | "active";
  document: Record<string, unknown>; // the JSON as served
}

interface LpMetadataDraftBody {
  poolAddress: string;      // derived locally
  name: string;
  symbol: string;
  description?: string;
  website?: string;
  image?: string;           // base64 or data URL
}

interface LpMetadataPatch {
  name?: string;
  symbol?: string;
  description?: string | null; // "" or null clears it
  website?: string | null;     // "" or null clears it
}
```

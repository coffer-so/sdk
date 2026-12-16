# Jupiter zaps

Any token into a pool, or a pool share into any token, in **one transaction
with one signature**. The SDK plans, checks and composes; your app asks Jupiter
(through your own proxy, the API key is a secret), simulates, signs and sends.

| | Route `direct` | Route `pool` |
|---|---|---|
| Zap in | Jupiter buys every pool token, then `add_liquidity` | one Jupiter swap into one pool token, then `swap_route_join_v1` |
| Zap out | `remove_liquidity`, then Jupiter sells every token | `remove_liquidity`, swaps inside the pool for some tokens, Jupiter for the rest |

`direct` is the main route. `pool` is for a token Jupiter does not trade and for
pools whose swaps do not all fit.

## Quote, compile, sign

```ts
const zap = new JupiterZapClient({ pool: new CofferPoolClient({ config, poolAddress }), fetchBuild });

const quote = await zap.quoteZapIn({ user, inputMint, amountIn, slippageBps: 50 });
if (!quote.ok) throw quote.error;            // quote.error.reason
quote.data.estimatedLp; quote.data.minimumLp; quote.data.leftovers;

const probe = compileJupiterZap({ zap: quote.data, blockhash });
// simulate probe.data.transaction, then:
const final = compileJupiterZap({
  zap: quote.data, blockhash,
  computeUnitLimit: zapComputeUnitLimit(quote.data, simulation.unitsConsumed),
  computeUnitPriceMicroLamports: price,
});
```

`quoteZapOut({ user, lpAmount, outputMint, slippageBps })` works the same and
returns `estimatedOut` and `minimumOut`.

`fetchBuild(request, signal)` is the only network call the SDK leaves to you. It
resolves with the JSON of Jupiter `GET /swap/v2/build`, asked with
`jupiterBuildQuery(request)` and `wrapAndUnwrapSol=false`. A proxy must pass
`maxAccounts`, `dynamicSwap` and `excludeDexes` on. For "no route" return
Jupiter's error body or throw `JupiterNoRouteError`.

Runnable: `examples/09-jupiter-zap.ts`.

## What is guaranteed

A step spends at most what the step before it guarantees on chain.

1. The Jupiter program refuses a swap below `leg.minOut`. Both `leg.minOut` and
   `leg.quotedOut` are what the wallet is credited: a Token-2022 transfer fee of
   the bought token is already taken off. Only the older V1 instructions, which
   `/swap/v2/build` does not return, get the fee subtracted as a precaution.
2. `add_liquidity` takes ceilings, and the ceilings are those minimums. The
   deposit is a second transfer, so its own transfer fee still counts.
   `minimumLp` is its own floor.
3. `remove_liquidity` gets a minimum per token, and each later swap sells
   exactly that minimum.

So an earlier balance of the wallet is never an input, and a transaction that
cannot keep a promise fails as a whole. What the swaps pay above their minimum
stays in the wallet: show `leftovers`. With `poolSlippageHundredthsBps: 0` a zap
out leaves nothing over, but fails when the pool moves before it lands.

`balanceGuards` (default on) adds a Lighthouse check for every account with an
earlier balance that a Jupiter route can write, also for tokens in between.

The Jupiter reply is untrusted. `validateJupiterBuild` decodes the instruction
and compares the amount, quote, slippage, wallet, accounts, mints and token
programs with the request. It refuses platform fees, a second signer, other
instructions and a route through the pool itself. Lookup tables are read from
the chain, never from the reply. What the DEX programs inside the route do is
Jupiter's responsibility, as in any Jupiter swap.

## SOL

`So111…112` as input means native SOL. It is wrapped into a wSOL account that
this transaction opens and closes. A wSOL account the wallet already had stays
open and keeps its balance; `spendExistingWsol` takes part of it on purpose.

For a SOL output `unwrapSol` decides about an existing wSOL account: `"auto"`
closes it only when it is empty, `"always"` also unwraps what was in it,
`"never"` pays wSOL. `outputIsNative` says what the user gets.

## Limits

`too_large` means one of:

| Limit | Typical cause | What helps |
|---|---|---|
| 1232 bytes, less 128 for the wallet | four or more Jupiter swaps; a pool of five or more tokens without a lookup table | `route: "pool"` (automatic); `initialize_pool_alt`, or any table of your own in `lookupTables` |
| 64 accounts | long routes | a lower `maxAccounts` (automatic) |
| 64 instructions, inner ones and the compute budget included | a first-time wallet that must open about seven accounts or more | a shorter route, or one without the heavy venues Scorch and Meteora DLMM (both automatic); open the accounts first |

`compiled.steps` is the least a zap runs: opening an account takes 5, a Jupiter
swap 2 and 3 or more per hop. Some venues run more, and only a simulation with
`innerInstructions: true` knows the exact number. Wallets add their own checks
while they sign, so count again before you send: the top-level instructions of
the signed transaction plus the inner ones of the simulation must be at most
`MAX_TRANSACTION_STEPS`. A quote keeps `ZAP_WALLET_RESERVE_STEPS` free for them
when a shorter route at about the same price allows it.

Zaps in on route `pool` or with three Jupiter swaps ask for `dynamicSwap=false`:
a venue picked on chain could run more instructions than the simulation did.

The client lowers the account limit, then moves swaps into the pool, then gives
up. It never splits a zap and never drops a guard.

Other limits: exact input only, so "receive exactly X" is not possible. Jupiter
exists on mainnet only; elsewhere use `route: "pool"` with a token of the pool,
which asks for no build. Pools with a native hook need `resolveHookExtras`.
Pools with a token that has an armed transfer hook work on `direct` only.

## Errors

`error.reason` decides what to do next; `error.code` is one of the general SDK
codes.

| Reason | Meaning |
|---|---|
| `price_moved` | below `minimumAccepted`; show the new quote |
| `no_route` | Jupiter and the pool cannot trade a token |
| `too_large` | see above |
| `build_failed`, `rpc_failed` | an outage or a rate limit; try again |
| `build_rejected` | the reply did not match the request; do not retry the same reply |
| `amount_too_small` | a part of the zap rounds to nothing |
| `pool_unavailable`, `token_unsupported`, `account_ineligible` | paused pool or mint, frozen account |
| `invalid_input`, `aborted` | the caller's side |

A missing balance is not an error, so that a preview works: compare
`zap.wallet.inputBalance` with `inputAmount`, and `lamports` with
`requiredLamports` plus the network fee.

## Building blocks

The client is made of pure functions you can use on their own:
`planJupiterZapIn` / `planJupiterZapOut` (what to ask for), `quoteExit` (what LP
pays, and the pool after it), `validateJupiterBuild`, `loadZapWallet` (one RPC
request), `composeJupiterZapIn` / `composeJupiterZapOut`, `compileJupiterZap`,
`selectLookupTables` and `buildTokenBalanceGuardIx`.
`CofferPoolClient.fromSnapshot(config, pool)` prices a pool state you already have.

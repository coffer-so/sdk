# Recorded Jupiter replies

Solana mainnet, unsigned, with throwaway takers. Accounts and instruction bytes are as recorded.

| File | Request | Swap instruction |
|---|---|---|
| `route-v2.json` | `/swap/v2/build`, 2026-12-16, 0.1 SOL to USDC, two parallel steps, taker = the all-zero address | `route_v2` |
| `shared-accounts-route-v2.json` | `/swap/v2/build`, 2026-12-10, 5 USDC to USDT, three steps | `shared_accounts_route_v2` |
| `token-2022-output.json` | `/swap/v2/build`, 2026-12-07, 5 USDC to ANT (Token-2022) | `route_v2` |
| `v1-route.json` | `/swap/v1/swap-instructions`, 2026-12-10, 0.005 SOL to USDC | `route` |
| `v1-shared-accounts-route.json` | same quote with shared accounts | `shared_accounts_route` |

Changed: lookup tables keep their first two addresses (the SDK reads contents from the chain only), and the V1 files keep only the fields the tests use.

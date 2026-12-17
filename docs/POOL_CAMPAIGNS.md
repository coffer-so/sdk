# Pool campaigns ("Pool Cup")

Pools created during a campaign compete for votes. Backend: `src/campaign/pool-cup/` (December 2026).

## Rules (decided by the backend)

- **In the cup:** every pool the program created inside `[startsAt, endsAt]`, unless moderation hid it.
- **A vote:** a wallet whose **own** position in the pool is worth `minVoteUsd` ($1) or more:
  `min(LP balance, LP received from its own deposits and zaps) × LP price`.
  LP tokens that only came in by transfer do not count, and the pool's creator never votes for it.
  A wallet may vote for any number of pools.
- **Places:** votes desc, then TVL desc. `prizeUsd` goes to the prize places, and only to pools with at least one vote.
  `teamPickUsd` goes to the Team pick pool; the team sets it by hand, and `teamPick.pool` is null until then.
- **While live**, positions are refreshed at most once a minute (`asOf`).
- **Final result:** one snapshot at `endsAt`, published a few hours later (`finalized: true`).
  Sybil wallets or pools excluded by the team change the table before and after the freeze.

## Methods (`CofferBackendClient`)

| Method | Route | Auth |
|---|---|---|
| `getPoolCampaigns()` | `GET /api/campaign/pools` | — |
| `getPoolCampaignInfo(campaign)` | `GET /api/campaign/pools/:campaign/info` | — |
| `getPoolCampaignLeaderboard(campaign, page, limit)` | `GET /api/campaign/pools/:campaign/leaderboard` | — |
| `getMyPoolCampaign(campaign)` | `GET /api/campaign/pools/:campaign/me` | SIWS |

An unknown slug is a 404. The first campaign is `pool-cup-1`.

## Page recipe

- **Header and figures:** `getPoolCampaignInfo` → `prizePoolUsd`, `poolsEntered`, `totalVotes` (sum over pools) or `uniqueVoters` (distinct wallets).
- **Countdown:** `msUntilEnd`.
- **Leaderboard:** `getPoolCampaignLeaderboard` rows. Each row has `place`, `imageUrl` (LP avatar), `poolName`, `creator.profile?.username ?? short(creator.address)`, `votes`, and `prizeUsd > 0` as the badge.
- **"Your result":** `getMyPoolCampaign`:
  - `pools.length === 0` → no pool yet;
  - `best` → place and votes of the best pool;
  - `wonUsd > 0` after the end → what was won.
- **Team pick:** `info.teamPick.pool` (null until announced).

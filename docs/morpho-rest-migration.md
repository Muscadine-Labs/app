# Morpho GraphQL → REST migration (app) — done

Morpho shuts down `https://api.morpho.org/graphql` on **January 31, 2027** (moved from
Jan 29; GraphQL deprecation warnings say `removalAt: 2027-01-31`, checked 2026-12-08),
so that is the deadline. The app no longer calls GraphQL: every Morpho read
goes through Morpho REST (`src/lib/morpho-rest.ts`) or the chain.

Sources: migration guide https://docs.morpho.org/developers/api/migrate-from-graphql/,
REST reference https://docs.morpho.org/api/, OpenAPI https://docs.morpho.org/openapi.json.
Checked live against GraphQL on all four registry vaults and a real holder on
2026-11-25 (numbers below).

This file is also the scaffolding for later: section 3 lists what REST does not
have, what the app does instead, and exactly what to change if Morpho adds it.
**Before touching a gap, re-check the OpenAPI spec**: Morpho is still adding
routes. No paid RPC plan or indexer is used (decision 2026-11-25), so a feature
REST cannot serve stays dropped until Morpho adds it.

---

## 1. How Morpho is read now

| Piece | File | Notes |
| --- | --- | --- |
| HTTP client | `src/lib/morpho-rest.ts` | `morphoRestGet` / `morphoRestList` (cursor paging, max 20 pages, throws rather than return a cut list). 60s Next data cache + in-memory cache, in-flight dedupe, retries on 429/502/503/504 honouring `Retry-After` up to 3s, a rate limit or outage serves the last good response for 10 min. `revalidate: 0` = always fresh (per-wallet reads). `MorphoRestError` carries `status` and `rateLimited`. Optional server-only `MORPHO_API_KEY` switches to `private.api.morpho.org` (`x-api-key`). |
| Typed reads | `src/lib/morpho-rest-data.ts` | Vault (5 min), state (60s), allocations (60s), roles (5 min), token (1h), price (60s), market params (1h), market state (60s). Helpers: `marketSupplyApy`, `managementFeePerYear`, `wadToFraction`, `adapterTypeName`, `allRestCaps`. |
| Per-wallet reads | `src/lib/morpho-rest-wallet.ts` | Position, performance (profit), position history, activity. Never cached. |
| Market details | `src/lib/vault-v2-markets.ts` | `loadMarketDetails` (params, tokens, state, supply APY), `loadPrices`. |

| Route | REST endpoints |
| --- | --- |
| `/api/prices` | `/v0/tokens/{t}/price` (spot) + `/v0/tokens/{t}` (logo), per token |
| `/api/user/morpho-positions` | `/v0/vaults-v2/users/{u}/positions?chain_ids=&active_only=`, then per row `/v0/vaults-v2/{v}` (name, asset), price, and `/position/performance` (open positions only) |
| `.../period-earnings` | `/position/performance` ×4: now, and `as_of_date` 7 / 30 / 365 days back (nearest UTC midnight) |
| `.../earned-interest` | `/position`, `/position/performance` (`net_earnings_assets`), vault, price; activity fallback unchanged |
| `.../position-history` | `/position/history?lookback=` + `/position` (live tip) + vault + price |
| `.../activity` | `/position/activity` (wallet only); transfers valued from `/state/history` totals |
| `.../complete` | `/v0/vaults-v2/{v}`, `/v1/vaults-v2/{v}/state`, `/allocations`, `/sentinels`, `/allocators`, price, each funded market's params + state |
| `.../history` | `/state/history?lookback=` + `/apy/history?lookback=` + vault + price |
| `.../allocations` | `/allocations` + each listed market's params, tokens and state |
| `.../caps` | `/allocations` (market, token and adapter caps) + market params + token symbols |
| `.../pending` | `/pending-governance-actions` `action_type` + `parameters` → calldata rebuilt with `encodeFunctionData` (`unknown` rows: tx receipt → `Submit` calldata) → `executableAt` (chain); fees from the vault, labels from `/allocations` + markets |

Period → REST `lookback` (`POSITION_LOOKBACK` in `api-utils.ts`): 7d →
`seven_days` (hourly), 30d → `thirty_days` (daily), 90d → `ninety_days` (daily),
1y and all → `inception` (daily today; `one_year` is weekly, so 1y keeps the last year
of inception). Morpho picks `inception` sampling by age (OpenAPI: "selected automatically"; guide: hourly, daily or monthly): checked 2026-12-09, a Base vault 18 months old is still daily, but vaults and markets from 2024 come back **monthly** (~30 points). Our vaults are about a year old. Once they cross that line, 1y cut from inception would have about 12 points, worse than weekly `one_year`, so switch 1y to `one_year` then (watch point spacing). Position history for 30d also reads `seven_days` and uses it for
the last week, because the vault page and dashboard cut their 7D chart from the
30d series. REST ends a history with an off-grid point at "now"; the position
route drops it (the live tip from `finalizePositionHistory` covers it).

---

**Pending calldata (done 2026-12-08):** the calldata is rebuilt from `/pending-governance-actions` `action_type` + `parameters` (every V2 action type in the OpenAPI spec is mapped in `encodePendingAction`), which drops the receipt read for every decoded row. Checked on 2026-12-08 against all 12 decoded pending actions on Base Vault V2s: each matched its `Submit` calldata byte for byte (kept as a test fixture). REST returned 17 of the 29 rows it listed as `unknown` (no parameters), mostly vault-setup batches; those still read the receipt. The `executableAt(data)` multicall stays: the indexer can keep listing an applied or revoked change.

## 2. Trade-offs (accepted 2026-11-25)

| Area | GraphQL had | Now | Size of the difference (2026-11-25) |
| --- | --- | --- | --- |
| Headline net APY | `netApy`, instant | Computed (`instantGrossApy` in the complete route): each funded market's supply APY (Adaptive Curve IRM from REST market state, `marketSupplyApy`) weighted by the vault's live supply, over total assets, then `× (1 − performance fee) − management fee`. Falls back to REST `apy-averages?lookback=six_hours` if a market's APY is unknown (non-Adaptive-Curve IRM). | Within 0.02 pp of GraphQL on all four vaults; can be fresher than GraphQL's vault figure (GraphQL's vault `netApy` lagged a market move by minutes). |
| Market supply APY (allocation table) | `netSupplyApy` | `marketSupplyApy` from REST state, rate at target as of the last accrual (same as Morpho's own figure; adapting it for the time since overstated a market that had not accrued in 2 days by 30%). Other IRMs: REST 6h average. | Within 0.03 pp. |
| USD values | Per-point `*Usd` with historical prices | Spot price × amount everywhere, history included. Fine for USDC; cbBTC / WETH history is valued at today's price. | — |
| Vault APY chart | `avgNetApy` per bucket | REST `apy/history` points are **trailing averages**: `seven_days` → 1-day, `thirty_days` → 7-day, `ninety_days` / `inception` → 30-day. The chart is smoother. | — |
| Vault 30D charts | Hourly | Daily (`thirty_days`). 7D stays hourly. | — |
| Force-deallocatable liquidity | `forceDeallocatableLiquidity` | Computed: for each funded market except the liquidity route, min(vault supply, market cash). A failed market read counts as 0. REST `/v0/vaults-v2/{v}/withdrawal-options` has the same figure per adapter (`force_deallocatable_assets`, plus `penalty_rate_wad`); switch to it if the two ever disagree. | Matches to the raw unit (± interest since indexing). |
| Instant liquidity, idle, totals | GraphQL fields | `/state` `withdrawable_assets`, `idle_assets`, `total_assets`. | Exact. |
| Positions, profit | `vaultV2Positions`, `pnl` | `/users/{u}/positions` + `/position/performance`. | Exact (same `pnl`). |
| Vault `warnings`, `listed`, `metadata` | Fields | Not in REST. Not shown to users anyway. | — |

---

## 3. Dropped until Morpho adds them

Each entry: what is gone, what the app does now, and what to restore.

### 3.1 Historical USD prices

- **Gone:** per-point USD at that day's price.
- **To restore:** if REST adds a historical price route, price each point in the
  `history` and `position-history` routes (`toUsd`) at its timestamp.

---

## 4. Gap register: GraphQL fields REST does not have

Checked 2026-11-29, re-checked **2026-12-17** against https://docs.morpho.org/openapi.json. New since: vault `/positions` (every holder), market `/supply-positions`, `/borrow-positions`, `/transactions` (incl. liquidations with bad debt), `/public-allocator-vaults`, `/v0/blocks/{b}/timestamp`, `/v0/curators`; vault `state/history` gained `pa_reallocatable_assets`; `apy/history` gained `lookback=six_hours` and `apy_excluding_loss`. None of them fills a row below (curator uses the holder and market routes). Still missing: a token price history route, per-bucket APY, an `interval` param, and a vault `net_apy`. For each gap: could one cheap
on-chain read (a multicall the app already makes, or one more call in it) fill it? If yes it
would be added; if not, it stays dropped until Morpho adds a field. **Re-check the spec before
touching any row**: Morpho keeps adding routes, and private routes (`private.api.morpho.org`,
API key) are listed with `security: ApiKeyAuth`.

| GraphQL field | Used for | REST today | Cheap RPC? | Decision | Watch for |
| --- | --- | --- | --- | --- | --- |
| Per-point `*Usd` (historical prices) | USD on history and position charts | Spot `/tokens/{t}/price` only | **No.** Chainlink `getRoundData` needs a round id per point (hundreds of calls for a year) | Spot × amount (§3.1) | A token price history route |
| Vault `netApy` (instant) | Headline APY | `/apy-averages` (windows), market state | Not needed: computed from REST market state | Computed (§2) | A `net_apy` field on vault `/state` |
| `avgNetApy` per history bucket | Overview APY chart | `/apy/history` (trailing averages) | **No.** Per-bucket APY from share price needs archive reads at past blocks | Trailing averages (§2) | Per-bucket APY in `/apy/history` |
| Hourly 30D series | 30D charts | `thirty_days` is daily | **No** (same archive problem) | Daily (§2) | An `interval` param |
| `forceDeallocatableLiquidity` | Liquidity warning, overview | **Now in REST** (`/withdrawal-options`) | Not needed | Computed from markets already read (§2) | — |
| Vault `warnings`, `listed`, `metadata` | Not shown to users | None | **No.** Morpho's off-chain curation | Not needed | — |

**Re-checked 2026-12-24** (OpenAPI spec + live calls): no route the app reads was removed or
deprecated, and no row above changed (token price history is still a 404). `inception` history is
still daily on all four registry vaults. In the spec but not in these notes before:

- `/position/performance?as_of_date=YYYY-MM-DD` (public), **used by `/period-earnings`**: earnings up
  to the start of that UTC day. Today's `net_earnings_assets` minus that figure is the past week /
  month / year; all time is today's figure. Checked live: 0 for a position not opened yet, the final
  value for one closed before the date (so a period after the exit reads 0).
- `/v0/vaults-v2/{v}/users/{u}/withdrawal-options` (public): one user's exits (withdraw, force
  withdraw, redeem in kind) with max assets and penalty. Not used yet. Useful for an in-kind redemption preview.
  It is an indexed quote, so the send path must keep reading the chain.

**Re-checked 2026-12-28:** shutdown date unchanged, every route the app reads answers, none is deprecated,
and token price history is still a 404.

The send path never depends on any of these: amounts, gates, caps and force plans are read on
chain at send time.

## 5. Keeping it healthy

- REST silently ignores unknown query params: check names against the spec.
- Amounts are integer strings in base units; `share_price_ray` is
  decimals-adjusted (1.04 × 1e27 for a USDC vault worth 1.04 USDC a share), so
  raw share → asset conversions use `total_assets / total_supply`, never the ray.
- `management_fee_wad` (vault) and `setManagementFee` calldata are **per second**;
  multiply by 31,536,000 for the yearly rate the UI shows.
- Public host limit: 750 req/min per IP; 3,334 in 10 min blocks the IP for 7 days.
  Vercel IPs are shared. If 429s show up, request a key and set `MORPHO_API_KEY`.
- A cold vault page is roughly: complete 6 + markets, allocations 3 + 2 per
  market, caps the same (shared cache), pending 3 (+ one receipt per `unknown` row). All cached 60s on
  the server, so repeat views cost nothing upstream.

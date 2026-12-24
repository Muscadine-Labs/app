**To Work on Today:**
- **Midnight adapter** goes live on USDC Prime, USDC Frontier and WETH Prime from Dec 25, 2026. Loans, caps and pending changes show; next: include the fixed rate in the headline APY (falls back to Morpho's 6h average once funded). Plan: `docs/midnight-adapter.md` in the curator repo.
- **Merge the Morpho REST migration before Jan 31, 2027** (Morpho shuts GraphQL down then; production still reads it until this merges). Done on its branch; trade-offs and dropped features: `docs/morpho-rest-migration.md`.
- See if we can optimize the repo, such as rpc / api calls
- Fix when a wallet is not on the sendassets gate, to have a pop up saying this wallet connect deposit into x vaults, you may continue to view positions, withdraw or to view vaults. Than on the vault pages dont have the deposit model, just withdraw. 

**Future (optional):**
- Morpho REST `inception` history turns monthly for older vaults (2024 vaults are monthly; ours are daily as of 2026-12-09). When our vaults' `inception` points stop being daily, move the 1y chart to `one_year` (weekly) — `POSITION_LOOKBACK` in `api-utils.ts`; see `docs/morpho-rest-migration.md` §1.
- When Morpho REST adds a historical token price route, price history points at their own day (`docs/morpho-rest-migration.md` §3.1). Every GraphQL field REST lacks, with the RPC check and what to watch for, is in §4 (gap register); re-check the OpenAPI spec against it now and then.
- Have multichain for viewing such as with stocks, vaults like robinhood chain. With the actual functions on settings be able to switch the chain.
- Smart wallet (AA) deposit issue when USDC is used for gas — investigate before changing tx code.
- Stock/token/cash boxes on dashboard. Was deleted because it was unnecessary. If website gains other functions can be useful to have for user experience to see their wallet and to abstract away crypto.
- Took out eth deposits / withdraws because we would have to rely on outside contracts or other issues with new abstracted smart wallets. Optional to add it back, but anyone can call on wrap/unwrap eth on weth contract. 

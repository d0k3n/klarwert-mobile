# Klarwert 1.8.0

This release addresses accounting-audit findings surfaced by real Trade
Republic statements and introduces Portuguese CIRS / Anexo J tax reporting.

## Accounting & Engine Fixes

- Pairs `WARRANT_EXERCISE` and `TILG` rows within a 14-day window (including
  cross-day settlements in either order) into a single extinction disposal,
  eliminating standalone zero-share redemption rows.
- Splits trading **fees** and **transaction taxes** (e.g., stamp duty / FTT)
  through FIFO lot matches, products, asset-class summaries, tax reports, UI
  tables, and CSV exports.
- Apportions and defers disposal charges proportionally on partial short sales
  without double-counting, and uses deterministic same-timestamp tie-breaking.
- Switches `roundTo()` to symmetric half-away-from-zero without negative zero,
  computes reconciliation from unrounded sums, anchors `pl_insights` to the
  year start, and uses statement calendar dates consistently for fiscal-year
  cutoffs and dividends.
- Hardens market quotes: rejects non-positive prices (e.g., Finnhub zero
  quotes), expands exchange suffix currencies, converts `GBp`/`GBX` quotes to
  `GBP`, checks `profile_currency` for `.L`/default-USD tickers, and caches FX
  rates per currency.
- Normalizes German/English derivative underlying aliases (`silber → Silver`,
  `rohöl → Crude Oil`, `platin → Platinum`, `kupfer → Copper`).
- Expands card MCC categories and falls back to `description` for blank-name
  card refunds across spending, uncategorized vendors, and card transactions.
- Adds best-effort storage garbage collection for superseded generation files,
  `409` revision checks on `automatic_projection`, stale knock-out ID pruning
  on replace uploads, separated `costAsOf`/`asOf` performance dates, and
  spreadsheet formula-injection escaping in CSV exports.

## Portuguese CIRS / Anexo J Tax Reporting

- Adds **Anexo J Quadro 9.2A** strict FIFO lot-level lines (`G01` stocks,
  `G20` ETFs/funds) conserving disposal cents, with holding days, `<365d`
  short-term flag (Art. 72.º n.º 14 CIRS), and Lei n.º 31/2024 exclusion rates
  (10% / 20% / 30% for 2 / 5 / 8+ calendar years).
- Adds **Anexo J Quadro 9.2B** summary for derivatives (`G30`) and warrants /
  knock-outs (`G31`) alongside lot-level audit lines.
- Ring-fences **Category G** capital gains from **Category E** taxable income
  (`E11` dividends, `E21` interest) and tracks the 5-year FIFO loss
  carryforward queue (Art. 55.º n.º 1 d) CIRS, conditional on *englobamento*).
- Excludes **Saveback** cashback credits from taxable Category E income on
  receipt while pairing 1-to-1 with reinvested ETF purchases and preserving
  paid ETF cost basis.
- Adds **Download Anexo J CSV** (`anexo_j_cirs_<year>.csv`), CIRS summary
  tables, collapsible lot-level FIFO detail, and `tax_status` in tax exports.

## Validation

Validation: 276 tests passed, `tsc --noEmit`, `node --check web/dashboard.js`,
and `npm run build:web` succeeded. Verified exact reconciliation (`€0.00`
difference) and cent-conserving CIRS bucket sums on real statements spanning
2025–2026 without committing personal data.

The release workflow builds and verifies the signed Android APK and publishes
it with its SHA-256 checksum. Installation and sharing on a physical Android
device have not been verified in this release preparation.

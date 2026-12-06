# 簡易進銷存系統 (Simple Inventory System)

**目前版本：v1.6.6**

A single-user, offline, portable inventory/purchasing/sales system for Taiwanese rubber-seal traders, replacing paper-based monthly reconciliation (對帳).

## Features

- **Products**: name, spec (e.g. `UN 27*35*5`), material (NBR/FKM/Silicone/EPDM/PU), note, stock + safety stock
- **Purchases**: CNY pricing, manually entered exchange rate locked per purchase, customs duty + freight included in total cost, auto-increase stock, query historical prices by supplier/date
- **Sales**: Auto-decrease stock with insufficient-stock warning, query historical sale prices by customer/date
- **Inventory costing**: Moving average is replayed by effective document date; backdated edits recompute later sale costs, while locked statement periods are protected
- **Opening stock & stocktakes**: Dated inventory adjustments replay with weighted-average costs and retain an audit trail
- **Audit & statements**: Before/after audit history and immutable issued statement snapshots
- **Backup recovery**: Validated SQLite restore, automatic pre-restore backup, and backup-first reset
- **CSV workflows**: Preview and import/export masters and item-level purchase/sales documents with source-document deduplication
- **Tax**: 5% default, auto-compute untaxed/tax/gross, reverse-derive untaxed from gross
- **Monthly close**: 25th of each month (e.g. November = 10/26–11/25), auto-suggested, manually editable
- **Suppliers**: prepaid (pay-on-order) or monthly; customers monthly
- **Monthly statements**: own period summary, supplier payable statement, customer receivable statement, line-item detail with net/tax/gross totals
- **Supplier/customer/product detail pages** with history, cumulative amounts, unpaid/receivable, exchange-rate history
- **UI**: Clean, large fonts, left nav, CRUD + search, demo data included

## Architecture

- **Zero npm dependencies**: Node.js built-in `node:sqlite` + `node:http` only
- **Frontend**: Vanilla ES modules, no build step
- **Portability**: Ship `runtime/node.exe` (~98.9 MB) in-project; no install, no admin rights, no registry/AppData writes
- **Weighted moving average costing**: purchases update `products.avg_cost_twd` and `stock_qty`; sales record COGS as `qty × avg_cost_twd` at sale time
- **All money stored as integer cents (分)**; display divides by 100
- **Non-negative stock**: `products.stock_qty` has `CHECK (stock_qty >= 0)`; if replay finds a shortage, the whole document operation rolls back and returns `CONFLICT`
- **Quantity precision**: quantities accept at most 3 decimal places; internally they accumulate as integer thousandths (`qtyMilli`); more than 3 decimals is rejected, never silently rounded
- **Exact money arithmetic**: `exchange_rate`, `tax_rate` and quantities are stored as REAL, but every money multiplication and division goes through the exact-decimal helpers in `shared/domain.mjs` (`mulHalfUp`, `divHalfUp`, `lineAmount`, `taxOf`, `netFromGross`, `apportion`), never float multiplication. Supplier payable TWD = each line converted separately then summed + tax converted once for the whole document (`payableTwd`)

## Quick Start

### Option A: Portable (recommended)
1. Run `scripts/make-runtime.ps1` to copy `node.exe` to `runtime/`
2. Double-click `啟動.bat`
3. Browser opens at `http://127.0.0.1:3847/`

### Option B: With Node.js installed
```bash
node server.mjs
```
Then open `http://127.0.0.1:3847/`

## Project Structure

```
.
├── 啟動.bat              # Portable launcher (batch)
├── 使用說明.txt           # User manual (Traditional Chinese)
├── README.md             # This file
├── server.mjs            # HTTP server entry point
├── src/
│   ├── db.mjs            # SQLite connection, migration, transactions
│   ├── errors.mjs        # AppError class
│   ├── schema.sql        # Database schema
│   ├── backup.mjs        # Database backup (VACUUM INTO) + prune
│   ├── repo/             # Data access layer
│   │   ├── products.mjs
│   │   ├── parties.mjs   # suppliers & customers
│   │   ├── purchases.mjs
│   │   ├── sales.mjs     # moving-average COGS + stock deduction
│   │   ├── inventory.mjs # replay stock, average cost and COGS in effective order
│   │   ├── statements.mjs # monthly statements + period locking
│   │   ├── inventory-adjustments.mjs # opening stock and stocktake movements
│   │   └── stats.mjs     # dashboard, product history, party ledger
│   └── http/
│       ├── router.mjs    # minimal HTTP router
│       └── routes.mjs    # REST API endpoints
├── shared/
│   └── domain.mjs        # shared money/tax/period calculations (Node + browser)
├── public/               # Frontend (served statically)
│   ├── app.js            # SPA router + view mounting
│   ├── app.css           # design tokens + styles
│   ├── print.css         # print layout (A4)
│   ├── index.html
│   ├── lib/
│   │   ├── api.mjs       # fetch wrapper
│   │   └── dom.mjs       # DOM helpers (el, parseHash, money)
│   └── views/
│       ├── _party.js
│       ├── dashboard.js
│       ├── products.js
│       ├── purchases.js
│       ├── sales.js
│       ├── suppliers.js
│       ├── customers.js
│       ├── statements.js
│       └── settings.js
├── data/                 # SQLite database (created on first run)
├── backups/              # Database backups
├── runtime/              # node.exe (copied by make-runtime.ps1)
├── scripts/
│   ├── make-runtime.ps1  # Copy node.exe to runtime/
│   └── audit-money.mjs   # Read-only payable audit for backup copies
└── test/                 # Node.js built-in tests (node --test test/)
```

## Development

### Run tests
```bash
node --test test/
```

### Start server
```bash
node server.mjs
```

### Create runtime bundle
```powershell
powershell -ExecutionPolicy Bypass -File scripts/make-runtime.ps1
```

## Auditing payable differences

Run the read-only audit against a backup copy, not a live database:

```bash
node scripts/audit-money.mjs path/to/backup.db
```

It compares the old `roundHalfUp(total_cny × exchange_rate)` with `payableTwd` (each line converted separately, then tax converted once), prints every differing purchase, and ends with the number of differences and the total difference in cents. Rows covered by an `issued` or `paid` supplier statement are marked as snapshot-protected: the issued snapshot is not rewritten. The script only runs `SELECT`s and does not modify the database file; because the database is in WAL mode, opening it may still create or update `-shm` / `-wal` sidecars, hence the backup-copy warning.

## Known Limitations

- `purchase_items.landed_unit_cost_twd` and `products.avg_cost_twd` are stored as integer cents. Sale COGS and stock valuation can therefore drift by up to about 0.5 cent × quantity. Purchase, sale and statement amounts themselves are exact and are not affected.

## Design Decisions

- **All money as integer cents**: Avoids floating-point errors; display divides by 100
- **Weighted moving average costing**: after a document is created or deleted, or edited in a way that changes its date, items or cost inputs (including backdated edits), `src/repo/inventory.mjs` replays every movement in effective order and rewrites `products.stock_qty`, `products.avg_cost_twd` and the COGS snapshot of each affected sale. Replay order is date, created time, type (`purchase` → `adjustment` → `sale`), document id, item id. Sale header-only edits that change neither the items nor the date (for example note, paid flag or tax rate) do not trigger a replay, so existing cost snapshots are kept; purchase edits trigger a replay when the date, exchange rate, tax, fees or items change (`updatePurchase`).
- **Exchange rate locked per purchase**: Historical costs are never rewritten by rate changes
- **Monthly accounting period**: 26th–25th, not calendar month
- **Statement locking**: `issued` and `paid` statements lock the period; must void before editing
- **Stock on products**: `stock_qty` and `avg_cost_twd` live on `products`; no legacy lot/allocation tables

## License

Internal use only.

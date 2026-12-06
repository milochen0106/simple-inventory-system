# 簡易進銷存系統 (Simple Inventory System)

**目前版本：v1.6.5**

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
│   └── make-runtime.ps1  # Copy node.exe to runtime/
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

## Design Decisions

- **All money as integer cents**: Avoids floating-point errors; display divides by 100
- **Weighted moving average costing**: `products.stock_qty` and `products.avg_cost_twd` are updated on purchase create/edit/delete; sales snapshot COGS as `roundHalfUp(qty × avg_cost_twd)` without changing avg cost. **Editing a sale's items** restores old stock and reissues at the **current** `avg_cost_twd` (COGS is recalculated at re-edit time), while header/tax-only edits keep existing cost snapshots.
- **Exchange rate locked per purchase**: Historical costs are never rewritten by rate changes
- **Monthly accounting period**: 26th–25th, not calendar month
- **Statement locking**: `issued` and `paid` statements lock the period; must void before editing
- **Stock on products**: `stock_qty` and `avg_cost_twd` live on `products`; no legacy lot/allocation tables

## License

Internal use only.

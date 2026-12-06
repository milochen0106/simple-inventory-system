// scripts/audit-money.mjs 的輸出與唯讀行為測試。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/audit-money.mjs', import.meta.url));

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * 建立 WAL 模式的檔案資料庫，內含一張兩行各 50 分、匯率 4.35 的進貨單。
 * 舊算法 roundHalfUp(100 × 4.35) = 435；新算法逐行 218 + 218 = 436。
 */
function createAuditDb(dir, beforeClose) {
  const dbPath = join(dir, 'audit.db');
  const db = openDb(dbPath);
  try {
    const supplierId = createParty(db, 'supplier', { name: '供應商' });
    const productId = createProduct(db, {
      name: 'O-Ring', spec: '10*2', price_unit: 'pcs',
    });
    createPurchase(db, {
      supplier_id: supplierId,
      date: '2026-12-01',
      exchange_rate: 4.35,
      tax_rate: 0,
      tax_in_cost: 0,
      customs_duty_twd: 0,
      freight_twd: 0,
      items: [
        { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_cny: 50 },
        { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_cny: 50 },
      ],
    });
    beforeClose?.(db, { supplierId, productId });
  } finally {
    db.close();
  }
  return dbPath;
}

function runAudit(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

test('audit reports the 1-cent difference and leaves the main file unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-money-'));
  try {
    const dbPath = createAuditDb(dir);
    const before = sha256(dbPath);

    const result = runAudit([dbPath]);

    assert.equal(result.status, 0);
    assert.match(result.stdout, /差異筆數：1/);
    assert.match(result.stdout, /總差額（新 - 舊）：1 分/);
    assert.match(result.stderr, /請對備份副本執行，勿對執行中的資料庫執行/);
    assert.equal(sha256(dbPath), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit marks differences covered by an issued statement as snapshot-protected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-money-stmt-'));
  try {
    const dbPath = createAuditDb(dir, (db, { supplierId }) => {
      db.prepare(`
        insert into statements
          (type, party_id, period_start, period_end, label, doc_no, status)
        values ('supplier', ?, '2026-12-01', '2026-12-31', '2026-12 月結', 'ST202612-S-001', 'issued')
      `).run(supplierId);
    });

    const result = runAudit([dbPath]);

    assert.equal(result.status, 0);
    assert.match(result.stdout, /差異筆數：1/);
    assert.match(result.stdout, /快照不會被改寫/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit exits 1 without a database path', () => {
  const result = runAudit([]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /用法：/);
});

test('audit exits 1 when the database path does not exist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-money-missing-'));
  try {
    const result = runAudit([join(dir, 'missing.db')]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /找不到資料庫檔案/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
// 以 namespace 匯入：mulHalfUp 尚未實作時，個別測試會各自失敗，
// 而不是整個檔案在 import 階段就中斷，方便確認每一個紅燈。
import * as domain from '../shared/domain.mjs';
import { openDb } from '../src/db.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createPurchase, getPurchase } from '../src/repo/purchases.mjs';

/** 測試用的獨立參考實作：整數 BigInt 有理數 half-up，不經過浮點數。 */
function halfUpDivideBigInt(numerator, denominator) {
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const quotient = abs / denominator;
  const remainder = abs % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

test('parseAmountOrThrow parses numeric 1.005 as exactly 101 cents', () => {
  assert.equal(domain.parseAmountOrThrow(1.005), 101);
  assert.equal(domain.parseAmountOrThrow(-1.005), -101);
});

test('mulHalfUp multiplies 50 cents by 4.35 to exactly 218 cents', () => {
  assert.equal(domain.mulHalfUp(50, 4.35), 218);
  assert.equal(domain.mulHalfUp(4.35, 50), 218);
});

test('lineAmount multiplies decimal qty 2.3 by 2995 cents as 6889', () => {
  assert.equal(domain.lineAmount(2.3, 2995), 6889);
});

test('mulHalfUp rounds negatives half away from zero', () => {
  assert.equal(domain.mulHalfUp(-50, 4.35), -218);
});

test('mulHalfUp expands scientific notation instead of drifting', () => {
  assert.equal(domain.mulHalfUp(1e-7, 10000000), 1);
  assert.equal(domain.mulHalfUp(1.5e-7, 10000000), 2);
  assert.throws(() => domain.mulHalfUp(1e-200, 1), /數值/);
});

test('mulHalfUp matches exact decimal arithmetic for random amounts and rates', () => {
  // 固定種子：可重現，且不依賴測試執行順序或時間。
  let seed = 20261206;
  const nextRandom = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };

  for (let i = 0; i < 500; i++) {
    const amountCents = Math.floor(nextRandom() * 1_000_000_000);
    // 倍率取三位小數的整數分子，例如 4350/1000 = 4.35。
    const rateThousandths = 1 + Math.floor(nextRandom() * 19999);
    const rate = rateThousandths / 1000;
    const expected = Number(halfUpDivideBigInt(
      BigInt(amountCents) * BigInt(rateThousandths),
      1000n,
    ));
    assert.equal(
      domain.mulHalfUp(amountCents, rate),
      expected,
      `amountCents=${amountCents} rate=${rate}`,
    );
  }
});

test('purchase TWD totals are exact; overseas forces tax to zero, local tax enters cost', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '台幣測試供應商' });
  const productId = createProduct(db, { name: '台幣測試品' });

  // 等值台幣 fixture：舊 50 分 × 4.35 = 217.5 → 218 台幣分。
  // 海外單即使送 tax_rate/tax_in_cost，後端強制歸零（D4-2）。
  const goodsOnly = createPurchase(db, {
    supplier_id: supplierId,
    date: '2026-12-06',
    import_mode: 'overseas',
    tax_rate: 0.05,
    tax_in_cost: 1,
    customs_duty_twd: 0,
    freight_twd: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 218 }],
  });
  const goodsDoc = getPurchase(db, goodsOnly.id);
  assert.equal(goodsDoc.header.import_mode, 'overseas');
  assert.equal(goodsDoc.header.tax_rate, 0);
  assert.equal(goodsDoc.header.tax_in_cost, 0);
  assert.equal(goodsDoc.header.subtotal_twd, 218);
  assert.equal(goodsDoc.header.tax_twd, 0);
  assert.equal(goodsDoc.header.total_twd, 218);
  assert.equal(goodsDoc.header.total_cost_twd, 218);
  assert.equal(goodsDoc.items[0].landed_unit_cost_milli, 218000);

  // 等值台幣 fixture：舊貨款 1000 分 × 4.35 = 4350；本土稅額
  // halfUp(4350 × 5%) = halfUp(217.5) = 218，稅入成本總成本 4350 + 218。
  const taxed = createPurchase(db, {
    supplier_id: supplierId,
    date: '2026-12-06',
    import_mode: 'local',
    tax_rate: 0.05,
    tax_in_cost: 1,
    customs_duty_twd: 0,
    freight_twd: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 4350 }],
  });
  const taxedDoc = getPurchase(db, taxed.id);
  assert.equal(taxedDoc.header.import_mode, 'local');
  assert.equal(taxedDoc.header.subtotal_twd, 4350);
  assert.equal(taxedDoc.header.tax_twd, 218);
  assert.equal(taxedDoc.header.total_twd, 4350 + 218);
  assert.equal(taxedDoc.header.total_cost_twd, 4350 + 218);
  assert.equal(taxedDoc.items[0].landed_unit_cost_milli, (4350 + 218) * 1000); // 毫分
});

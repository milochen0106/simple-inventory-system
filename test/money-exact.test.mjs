import test from 'node:test';
import assert from 'node:assert/strict';
// namespace 匯入：可斷言已移除的匯出（如 payableTwd）不存在，而不使整檔載入失敗。
import * as domain from '../shared/domain.mjs';
import { openDb } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty, getParty, listParties } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { partyLedger } from '../src/repo/stats.mjs';
import {
  createStatement,
  getStatement,
  previewStatement,
  setStatementStatus,
} from '../src/repo/statements.mjs';

/** 測試用獨立參考實作：整數 BigInt 有理數 half-up（.5 遠離零）。 */
function halfUpDivideBigInt(numerator, denominator) {
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const quotient = abs / denominator;
  const remainder = abs % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

/** 固定種子的可重現亂數。 */
function makeRandom(seed) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

test('supplier payable is TWD gross: ledger/statement twd equals gross, currency TWD', () => {
  // 全台幣化後不再有逐行匯率換算（payableTwd 已移除）。
  assert.equal(domain.payableTwd, undefined);
  assert.equal('payableTwd' in domain, false);

  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '台幣應付供應商' });
  const productId = createProduct(db, { name: '台幣應付品' });
  // 等值台幣 fixture：舊兩行各 50 分 × 4.35 = 217.5 → 218，合計 436；
  // 本土稅額 halfUp(436 × 5%) = halfUp(21.8) = 22，應付含稅 458。
  createPurchase(db, {
    supplier_id: supplierId,
    date: '2026-12-06',
    import_mode: 'local',
    tax_rate: 0.05,
    tax_in_cost: 0,
    customs_duty_twd: 0,
    freight_twd: 0,
    items: [
      { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 218 },
      { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 218 },
    ],
  });

  const ledger = partyLedger(db, 'supplier', supplierId);
  assert.equal(ledger.rows.length, 1);
  assert.equal(ledger.rows[0].net, 436);
  assert.equal(ledger.rows[0].tax, 22);
  assert.equal(ledger.rows[0].gross, 458);
  assert.equal(ledger.rows[0].twd, ledger.rows[0].gross);
  assert.equal(ledger.rows[0].currency, 'TWD');
  assert.equal(ledger.totals.gross, 458);
  assert.equal(ledger.totals.balance, 458);
  assert.equal(ledger.totals.currency, 'TWD');

  const preview = previewStatement(db, {
    type: 'supplier',
    party_id: supplierId,
    start: '2026-12-01',
    end: '2026-12-31',
  });
  assert.equal(preview.totals.gross, 458);
  assert.equal(preview.totals.twd, preview.totals.gross);
  assert.equal(preview.totals.currency, 'TWD');
  assert.equal(preview.rows.reduce((sum, row) => sum + row.twd, 0), 458);
  assert.ok(preview.rows.every((row) => row.currency === 'TWD'));
});

test('supplier ledger TWD gross matches exact arithmetic for random lines', () => {
  const db = openDb();
  const productId = createProduct(db, { name: '隨機台幣品' });
  const random = makeRandom(20261207);
  const rates = [
    { rate: 0, thousandths: 0n },
    { rate: 0.05, thousandths: 50n },
    { rate: 0.03, thousandths: 30n },
    { rate: 0.075, thousandths: 75n },
  ];
  for (let i = 0; i < 200; i++) {
    const supplierId = createParty(db, 'supplier', { name: `隨機供應商${i}` });
    const lines = Array.from(
      { length: 1 + Math.floor(random() * 5) },
      () => Math.floor(random() * 1_000_000),
    );
    const { rate, thousandths } = rates[i % rates.length];
    createPurchase(db, {
      supplier_id: supplierId,
      date: '2026-12-06',
      import_mode: 'local',
      tax_rate: rate,
      tax_in_cost: 0,
      customs_duty_twd: 0,
      freight_twd: 0,
      items: lines.map((amount) => ({
        product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: amount,
      })),
    });
    const subtotal = lines.reduce((sum, amount) => sum + amount, 0);
    const expectedTax = Number(halfUpDivideBigInt(
      BigInt(subtotal) * thousandths,
      1000n,
    ));
    const expectedGross = subtotal + expectedTax;
    const ledger = partyLedger(db, 'supplier', supplierId);
    assert.equal(ledger.rows.length, 1);
    assert.equal(ledger.rows[0].net, subtotal, `lines=${lines.join(',')} rate=${rate}`);
    assert.equal(ledger.rows[0].tax, expectedTax, `lines=${lines.join(',')} rate=${rate}`);
    assert.equal(ledger.rows[0].gross, expectedGross, `lines=${lines.join(',')} rate=${rate}`);
    assert.equal(ledger.rows[0].twd, expectedGross, `lines=${lines.join(',')} rate=${rate}`);
    assert.equal(ledger.rows[0].currency, 'TWD');
    assert.equal(ledger.totals.balance, expectedGross);
  }
});

test('taxOf uses exact multiplication across rates and half-cent boundaries', () => {
  assert.equal(domain.taxOf(1999, 0.05), 100); // 99.95 → 100
  assert.equal(domain.taxOf(10, 0.05), 1); // 0.5 → 1（遠離零）
  assert.equal(domain.taxOf(-10, 0.05), -1); // -0.5 → -1
  assert.equal(domain.taxOf(1000, 0.075), 75);
  assert.equal(domain.taxOf(333, 0.075), 25); // 24.975 → 25
  assert.equal(domain.taxOf(1050, 0.03), 32); // 31.5 → 32
  assert.equal(domain.taxOf(50, 0.03), 2); // 1.5 → 2
});

test('netFromGross divides exact decimal rates with half-up', () => {
  assert.equal(domain.netFromGross(105, 0.05), 100);
  assert.equal(domain.netFromGross(103, 0.03), 100);
  assert.equal(domain.netFromGross(1075, 0.075), 1000);
  assert.equal(domain.netFromGross(0, 0.05), 0);
});

test('taxOf and netFromGross match rational reference for random amounts', () => {
  const random = makeRandom(20261208);
  const rates = [
    { rate: 0.05, thousandths: 50n },
    { rate: 0.03, thousandths: 30n },
    { rate: 0.075, thousandths: 75n },
  ];
  for (let i = 0; i < 300; i++) {
    const gross = 1 + Math.floor(random() * 10_000_000);
    const { rate, thousandths } = rates[i % rates.length];
    const expectedTax = Number(halfUpDivideBigInt(BigInt(gross) * thousandths, 1000n));
    const expectedNet = Number(halfUpDivideBigInt(
      BigInt(gross) * 1000n,
      1000n + thousandths,
    ));
    assert.equal(domain.taxOf(gross, rate), expectedTax, `tax gross=${gross} rate=${rate}`);
    assert.equal(domain.netFromGross(gross, rate), expectedNet, `net gross=${gross} rate=${rate}`);
  }
});

test('apportion keeps the sum invariant with random weights', () => {
  const random = makeRandom(20261209);
  for (let i = 0; i < 300; i++) {
    const overheadCents = Math.floor(random() * 1_000_000_000_000);
    const weights = Array.from(
      { length: 1 + Math.floor(random() * 6) },
      () => Math.floor(random() * 1_000_000_000),
    );
    const parts = domain.apportion(weights.map((amountTwd) => ({ amountTwd })), overheadCents);
    assert.equal(parts.length, weights.length);
    assert.equal(
      parts.reduce((sum, part) => sum + part, 0),
      overheadCents,
      `weights=${weights.join(',')} overhead=${overheadCents}`,
    );
  }
});

test('apportion handles all-zero, single line, and huge amounts', () => {
  assert.deepEqual(
    domain.apportion([{ amountTwd: 0 }, { amountTwd: 0 }, { amountTwd: 0 }], 100),
    [33, 33, 34],
  );
  assert.deepEqual(domain.apportion([{ amountTwd: 7 }], 123), [123]);

  // overhead × weight 會超過 2^53，必須用 BigInt 才不會失真。
  const overhead = 9_000_000_000_000_000;
  const weights = [9_000_000_000_000, 1, 5000];
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const expected = [
    Number(halfUpDivideBigInt(BigInt(overhead) * BigInt(weights[0]), BigInt(total))),
    Number(halfUpDivideBigInt(BigInt(overhead) * BigInt(weights[1]), BigInt(total))),
    overhead
      - Number(halfUpDivideBigInt(BigInt(overhead) * BigInt(weights[0]), BigInt(total)))
      - Number(halfUpDivideBigInt(BigInt(overhead) * BigInt(weights[1]), BigInt(total))),
  ];
  const parts = domain.apportion(weights.map((amountTwd) => ({ amountTwd })), overhead);
  assert.deepEqual(parts, expected);
  assert.equal(parts.reduce((sum, part) => sum + part, 0), overhead);
});

test('apportion avoids float drift when overhead x weight exceeds 2^53', () => {
  // 現行浮點實作會得到 [1303063157572039, 12273976030539, 1247132438226264]。
  const overhead = 2_562_469_571_828_842;
  const weights = [8_361_801_624_298_096, 78_762_531_280_517, 8_002_892_252_057_791];
  assert.deepEqual(
    domain.apportion(weights.map((amountTwd) => ({ amountTwd })), overhead),
    [1303063157572038, 12273976030539, 1247132438226265],
  );
});

test('lineAmount matches an integer reference for all price units and decimal quantities', () => {
  const unitPrices = [1, 7, 50, 2995, 12000, 999999];
  const quantitiesHundredths = [1, 5, 23, 50, 99, 100, 101, 150, 230, 999, 1000];

  for (const priceUnit of ['pcs', 'set', '100pcs']) {
    // set 須給每組內含數量：此處每組 50 個，除數即 50（D3）。
    const unitsPerSet = priceUnit === 'set' ? 50 : null;
    const divisor = priceUnit === '100pcs' ? 100 : (unitsPerSet ?? 1);
    for (const quantityHundredths of quantitiesHundredths) {
      const qty = quantityHundredths / 100;
      for (const unitPrice of unitPrices) {
        const expected = Number(halfUpDivideBigInt(
          BigInt(quantityHundredths) * BigInt(unitPrice),
          BigInt(100 * divisor),
        ));
        assert.equal(
          domain.lineAmount(qty, unitPrice, priceUnit, unitsPerSet),
          expected,
          `qty=${qty} unitPrice=${unitPrice} priceUnit=${priceUnit}`,
        );
      }
    }
  }

  // 指定案例：2.3 × 2995 = 6888.5 → 6889。
  assert.equal(domain.lineAmount(2.3, 2995), 6889);
  // set 指定案例（D3-T1/T2）：500×1750÷50 = 17500；120×2500÷50 = 6000。
  assert.equal(domain.lineAmount(500, 1750, 'set', 50), 17500);
  assert.equal(domain.lineAmount(120, 2500, 'set', 50), 6000);
  assert.throws(() => domain.lineAmount(500, 1750, 'set'), /每組內含數量/);
});

test('supplier statement TWD equals gross (218) without conversion', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '台幣對帳供應商' });
  const productId = createProduct(db, { name: '台幣對帳品' });
  createPurchase(db, {
    supplier_id: supplierId,
    date: '2026-12-06',
    import_mode: 'overseas',
    tax_rate: 0,
    tax_in_cost: 0,
    customs_duty_twd: 0,
    freight_twd: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 218 }],
  });

  const preview = previewStatement(db, {
    type: 'supplier',
    party_id: supplierId,
    start: '2026-12-01',
    end: '2026-12-31',
  });
  assert.equal(preview.rows.length, 1);
  assert.equal(preview.rows[0].gross, 218);
  assert.equal(preview.rows[0].twd, preview.rows[0].gross);
  assert.equal(preview.rows[0].currency, 'TWD');
  assert.equal(preview.totals.gross, 218);
  assert.equal(preview.totals.twd, 218);
  assert.equal(preview.totals.currency, 'TWD');
});

test('supplier party totals are TWD gross summed over documents', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '台幣應付總額供應商' });
  const productId = createProduct(db, { name: '台幣應付總額品' });
  createPurchase(db, {
    supplier_id: supplierId,
    date: '2026-12-06',
    import_mode: 'overseas',
    tax_rate: 0,
    tax_in_cost: 0,
    customs_duty_twd: 0,
    freight_twd: 0,
    items: [
      { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 218 },
      { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 218 },
    ],
  });

  // 兩行各 218 台幣分，海外稅額歸零，應付總額 218 + 218 = 436。
  const party = getParty(db, 'supplier', supplierId);
  assert.equal(party.total_cents, 436);
  assert.equal(party.unpaid_cents, 436);

  const listed = listParties(db, 'supplier', { q: '台幣應付總額供應商' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].total_cents, 436);
  assert.equal(listed[0].unpaid_cents, 436);
});

test('partyLedger supplier TWD equals gross', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '明細台幣供應商' });
  const productId = createProduct(db, { name: '明細台幣品' });
  createPurchase(db, {
    supplier_id: supplierId,
    date: '2026-12-06',
    import_mode: 'overseas',
    tax_rate: 0,
    tax_in_cost: 0,
    customs_duty_twd: 0,
    freight_twd: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 218 }],
  });

  const ledger = partyLedger(db, 'supplier', supplierId);
  assert.equal(ledger.rows.length, 1);
  assert.equal(ledger.rows[0].gross, 218);
  assert.equal(ledger.rows[0].twd, ledger.rows[0].gross);
  assert.equal(ledger.rows[0].currency, 'TWD');
});

test('issued supplier statement snapshot is not rewritten by later data changes', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '快照供應商' });
  const productId = createProduct(db, { name: '快照品' });
  const created = createPurchase(db, {
    supplier_id: supplierId,
    date: '2026-12-06',
    import_mode: 'overseas',
    tax_rate: 0,
    tax_in_cost: 0,
    customs_duty_twd: 0,
    freight_twd: 0,
    items: [
      { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 218 },
      { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 218 },
    ],
  });

  const statementId = createStatement(db, {
    type: 'supplier',
    party_id: supplierId,
    period_start: '2026-12-01',
    period_end: '2026-12-31',
    label: '2026-12 月結',
  });
  setStatementStatus(db, statementId, 'issued');

  const snapshotBefore = db.prepare('select snapshot_json from statements where id = ?')
    .get(statementId).snapshot_json;
  assert.equal(getStatement(db, statementId).totals.twd, 436);

  // 繞過 API 直接改明細，模擬資料異動；已開立快照不得被改寫。
  db.prepare(`
    insert into purchase_items
      (purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_twd)
    values (?, ?, 1, 'pcs', 218, 218, 218)
  `).run(created.id, productId);

  const snapshotAfter = db.prepare('select snapshot_json from statements where id = ?')
    .get(statementId).snapshot_json;
  assert.equal(snapshotAfter, snapshotBefore);
  assert.equal(getStatement(db, statementId).totals.twd, 436);

  const preview = previewStatement(db, {
    type: 'supplier',
    party_id: supplierId,
    start: '2026-12-01',
    end: '2026-12-31',
  });
  // 全台幣後預覽以單頭含稅總額（gross）為權威金額，不再逐行換算加總：
  // 繞過 API 新增的明細未更新單頭，故即時預覽總額仍為 436（非舊制 218×3=654），
  // 各列 twd 僅為 gross 的分攤、加總須等於 gross。
  assert.equal(preview.totals.gross, 436);
  assert.equal(preview.totals.twd, preview.totals.gross);
  assert.equal(preview.rows.reduce((sum, row) => sum + row.twd, 0), 436);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAmountOrThrow, lineAmount, taxOf, netFromGross,
         apportion, periodFor, fmtMoney } from '../shared/domain.mjs';

test('parseAmount tolerates thousands separators, fullwidth digits, currency prefixes', () => {
  assert.equal(parseAmountOrThrow('1,200', '數量'), 120000);
  assert.equal(parseAmountOrThrow('４．５', '單價'), 450);
  assert.equal(parseAmountOrThrow('NT$ 300', '運費'), 30000);
  assert.equal(parseAmountOrThrow(' 0.05 ', '稅率'), 5);
});

test('parseAmount rejects garbage instead of returning NaN', () => {
  assert.throws(() => parseAmountOrThrow('abc', '單價'), /「單價」不是有效數字/);
  assert.throws(() => parseAmountOrThrow('', '數量'), /「數量」不是有效數字/);
});

test('lineAmount handles per-piece, per-100 and per-set pricing', () => {
  // 單價一律以「分」傳入：120元/百個 = 12000 分。
  assert.equal(lineAmount(100, 12000, '100pcs'), 12000); // 100個 × 120元/百個 = 120元
  assert.equal(lineAmount(100, 120, 'pcs'), 12000);      // 100個 × 1.20元/個 = 120元
  assert.equal(lineAmount(300, 12000, '100pcs'), 36000); // 300個 × 120元/百個 = 360元
  // set：數量為個數，單價為每組價，須給每組內含數量（D3-T1/T2 手算）。
  assert.equal(lineAmount(500, 1750, 'set', 50), 17500); // 500×1750÷50
  assert.equal(lineAmount(120, 2500, 'set', 50), 6000); // 120×2500÷50
  assert.throws(() => lineAmount(500, 1750, 'set'), /每組內含數量/);
  assert.throws(() => lineAmount(500, 1750, 'set', 0), /每組內含數量/);
});

test('taxOf rounds half up on the document total', () => {
  assert.equal(taxOf(96000, 0.05), 4800);
  assert.equal(taxOf(1999, 0.05), 100); // 99.95 → 100
});

test('netFromGross is the inverse of taxOf within one cent', () => {
  const gross = 151200;
  const net = netFromGross(gross, 0.05);
  assert.equal(net, 144000);
});

test('apportion sums exactly to overhead across 3 uneven lines', () => {
  const items = [{ amountTwd: 100 }, { amountTwd: 100 }, { amountTwd: 100 }];
  const parts = apportion(items, 100); // 100/3 除不盡
  assert.equal(parts.reduce((a, b) => a + b, 0), 100);
});

test('apportion splits evenly when every line amount is zero', () => {
  const items = [{ amountTwd: 0 }, { amountTwd: 0 }, { amountTwd: 0 }];
  const parts = apportion(items, 100); // 不得除以零，且總和仍須精確
  assert.equal(parts.reduce((a, b) => a + b, 0), 100);
  assert.deepEqual(parts, [33, 33, 34]); // 最後一項吸收尾差
});

test('periodFor uses the 26th-to-25th accounting month', () => {
  assert.deepEqual(periodFor('2026-12-03'),
    { start: '2026-11-26', end: '2026-12-25', label: '2026-12 月結' });
  assert.deepEqual(periodFor('2026-12-26'),
    { start: '2026-12-26', end: '2027-01-25', label: '2027-01 月結' });
  assert.deepEqual(periodFor('2026-01-10'),
    { start: '2025-12-26', end: '2026-01-25', label: '2026-01 月結' });
});

test('fmtMoney shows thousands and two decimals', () => {
  assert.equal(fmtMoney(567000), '5,670.00');
  assert.equal(fmtMoney(5), '0.05');
});

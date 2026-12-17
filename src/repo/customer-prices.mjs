// Sprint 7 SET-9 客戶別價格＋Sprint 10 F4 生效日期與變更歷史。
//
// 模型：同一客戶＋商品可有多筆不同 effective_from 的價格（預告調價）；
// 銷貨帶價依單據日期取 effective_from <= 單據日中最新生效者，
// 未來生效價不提前套用，補登舊單帶當時價格。仍可手動覆寫。
// 新增／修改／刪除（結束生效）全寫入 customer_price_history，不可刪歷史。
// 銷貨帶入順序：客戶別價格 → 商品預設售價 → 無（手動輸入）。
import { AppError } from '../errors.mjs';
import { nowIso, tx, writeAudit } from '../db.mjs';
import { getAuthUserId } from '../auth-context.mjs';
import { requireDateStr, todayTaipei } from './payment-terms.mjs';
import { getProduct } from './products.mjs';
import { getParty } from './parties.mjs';
import { assertNotClosed } from './controls.mjs';
import { assertTextLength, MAX_NOTE_LENGTH } from './text-limits.mjs';
import { assertMoneyBound, MAX_UNIT_PRICE_CENTS } from './guards.mjs';
import { pagedQuery } from './pagination.mjs';

function normalizePrice(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new AppError('客戶別售價必須是大於或等於 0 的整數（分）', 'BAD_REQUEST', { price_twd: value });
  }
  return assertMoneyBound(value, '客戶別售價', { max: MAX_UNIT_PRICE_CENTS, field: 'price_twd' });
}

function normalizeId(value, field, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new AppError(`${label}必須是正整數。`, 'BAD_REQUEST', { [field]: value });
  }
  return value;
}

function optionalText(value) {
  if (value == null || String(value).trim() === '') return null;
  assertTextLength(String(value).trim(), '備註', MAX_NOTE_LENGTH);
  return String(value).trim();
}

const SELECT = `
  select cp.*, c.name as customer_name, p.name as product_name, p.spec as product_spec,
         p.sku as product_sku, p.product_type, p.price_unit,
         p.default_sale_price_twd
    from customer_prices cp
    join customers c on c.id = cp.customer_id
    join products p on p.id = cp.product_id`;

export function listCustomerPrices(db, { customer_id = null, product_id = null, page, page_size } = {}) {
  const where = [];
  const params = [];
  if (customer_id != null && customer_id !== '') { where.push('cp.customer_id = ?'); params.push(Number(customer_id)); }
  if (product_id != null && product_id !== '') { where.push('cp.product_id = ?'); params.push(Number(product_id)); }
  const whereSql = where.length ? ` where ${where.join(' and ')}` : '';
  // 中-10：帶 page/page_size 時分頁；未帶維持陣列相容。
  return pagedQuery(db, {
    countSql: `select count(*) as c from customer_prices cp
      join customers c on c.id = cp.customer_id
      join products p on p.id = cp.product_id${whereSql}`,
    sql: `${SELECT}${whereSql} order by c.name, p.name, cp.effective_from, cp.id`,
    params, page, pageSize: page_size,
  });
}

/** 價格歷史（客戶或商品至少給一；新到舊）。歷史不可刪除，無刪除 API。 */
export function listCustomerPriceHistory(db, { customer_id = null, product_id = null } = {}) {
  const where = [];
  const params = [];
  if (customer_id != null && customer_id !== '') { where.push('h.customer_id = ?'); params.push(Number(customer_id)); }
  if (product_id != null && product_id !== '') { where.push('h.product_id = ?'); params.push(Number(product_id)); }
  if (where.length === 0) {
    throw new AppError('請提供 customer_id 或 product_id 查詢價格歷史。', 'BAD_REQUEST');
  }
  return db.prepare(`
    select h.*, u.username as changed_by_name
      from customer_price_history h
      left join users u on u.id = h.changed_by
     where ${where.join(' and ')}
     order by h.changed_at desc, h.id desc`).all(...params);
}

function writeHistory(db, {
  customer, product, action, oldPrice, newPrice, effectiveFrom, note,
}) {
  db.prepare(`
    insert into customer_price_history
      (customer_id, product_id, customer_name, product_name, action,
       old_price_twd, new_price_twd, effective_from, note, changed_by, changed_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    customer.id, product.id, customer.name, product.name, action,
    oldPrice ?? null, newPrice ?? null, effectiveFrom, note ?? null,
    getAuthUserId() ?? null, nowIso(),
  );
}

/**
 * 新增或更新客戶別價格。
 * effective_from 預設今天（Asia/Taipei），可設未來（預告調價）或過去（補登更正）；
 * 同客戶＋商品＋生效日已存在時更新該筆（action=update），否則新增（action=create）。
 * old_price_twd 為變更前「該生效日當下適用價」（同日舊值，或前一生效價）。
 */
export function upsertCustomerPrice(db, {
  customer_id, product_id, price_twd, effective_from, note,
} = {}) {
  const customerId = normalizeId(customer_id, 'customer_id', '客戶 ID');
  const productId = normalizeId(product_id, 'product_id', '商品 ID');
  const price = normalizePrice(price_twd);
  const effectiveFrom = effective_from == null || effective_from === ''
    ? todayTaipei() : requireDateStr(effective_from, '價格生效日期');
  const noteText = optionalText(note);
  // B-08：生效日落在關帳期間的客價不可新增/修改（回溯改價改寫已關帳期間帶價）。
  assertNotClosed(db, effectiveFrom, '客戶別價格（生效日）');
  return tx(db, () => {
    const customer = getParty(db, 'customer', customerId);
    const product = getProduct(db, productId);
    const existing = db.prepare(
      'select * from customer_prices where customer_id = ? and product_id = ? and effective_from = ?',
    ).get(customer.id, product.id, effectiveFrom);
    const prior = existing ?? db.prepare(`
      select * from customer_prices
       where customer_id = ? and product_id = ? and effective_from < ?
       order by effective_from desc, id desc limit 1`).get(customer.id, product.id, effectiveFrom);
    const at = nowIso();
    db.prepare(`
      insert into customer_prices
        (customer_id, product_id, price_twd, effective_from, note, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?)
      on conflict(customer_id, product_id, effective_from)
      do update set price_twd = excluded.price_twd, note = excluded.note,
                    updated_at = excluded.updated_at
    `).run(customer.id, product.id, price, effectiveFrom, noteText, at, at);
    const row = db.prepare(
      `${SELECT} where cp.customer_id = ? and cp.product_id = ? and cp.effective_from = ?`,
    ).get(customer.id, product.id, effectiveFrom);
    writeHistory(db, {
      customer, product,
      action: existing ? 'update' : 'create',
      oldPrice: prior ? Number(prior.price_twd) : null,
      newPrice: price, effectiveFrom, note: noteText,
    });
    writeAudit(db, {
      action: existing ? 'update' : 'create', table: 'customer_prices',
      recordId: row.id, before: prior ?? null, after: row,
      note: `客戶別價格${existing ? '修改' : '新增'}：${customer.name}／${product.name} `
        + `${prior ? `${Number(prior.price_twd)} → ` : ''}${price} 分，生效日 ${effectiveFrom}`
        + `${noteText ? `；備註：${noteText}` : ''}`,
    });
    return row;
  });
}

/**
 * 刪除一筆客戶別價格（結束該生效日價格；更早生效價若存在將重新適用於其後日期）。
 * 歷史留痕（action=delete），歷史本身不可刪。
 */
export function deleteCustomerPrice(db, id, { note } = {}) {
  return tx(db, () => {
    const row = db.prepare(`${SELECT} where cp.id = ?`).get(Number(id));
    if (!row) throw new AppError(`找不到客戶別價格（id：${id}）`, 'NOT_FOUND', { id });
    assertNotClosed(db, row.effective_from, '客戶別價格（生效日）');
    db.prepare('delete from customer_prices where id = ?').run(row.id);
    writeHistory(db, {
      customer: { id: row.customer_id, name: row.customer_name },
      product: { id: row.product_id, name: row.product_name },
      action: 'delete',
      oldPrice: Number(row.price_twd), newPrice: null,
      effectiveFrom: row.effective_from, note: optionalText(note),
    });
    writeAudit(db, {
      action: 'delete', table: 'customer_prices', recordId: row.id,
      before: row, after: null,
      note: `客戶別價格刪除（結束生效）：${row.customer_name}／${row.product_name} `
        + `${Number(row.price_twd)} 分，生效日 ${row.effective_from}`,
    });
    return { ok: true };
  });
}

/**
 * 解析銷貨帶入售價：依單據日期取生效中最新客戶別價，其次商品預設售價，皆無回 null。
 * date 未給時以今天（Asia/Taipei）為準。
 * @returns {{ price_twd: number|null, source: 'customer'|'default'|null,
 *             effective_from: string|null, as_of: string,
 *             customer_id: number, product_id: number, product_type: string, price_unit: string }}
 */
export function resolveCustomerPrice(db, customerId, productId, date = null) {
  const normalizedCustomerId = normalizeId(customerId, 'customer_id', '客戶 ID');
  const normalizedProductId = normalizeId(productId, 'product_id', '商品 ID');
  const asOf = date == null || date === '' ? todayTaipei() : requireDateStr(date, '單據日期');
  const customer = getParty(db, 'customer', normalizedCustomerId);
  const product = getProduct(db, normalizedProductId);
  const row = db.prepare(`
    select price_twd, effective_from from customer_prices
     where customer_id = ? and product_id = ? and effective_from <= ?
     order by effective_from desc, id desc limit 1`).get(customer.id, product.id, asOf);
  if (row) {
    return {
      price_twd: Number(row.price_twd), source: 'customer',
      effective_from: row.effective_from, as_of: asOf,
      customer_id: customer.id, product_id: product.id,
      product_type: product.product_type, price_unit: product.price_unit,
    };
  }
  if (product.default_sale_price_twd != null) {
    return {
      price_twd: Number(product.default_sale_price_twd), source: 'default',
      effective_from: null, as_of: asOf,
      customer_id: customer.id, product_id: product.id,
      product_type: product.product_type, price_unit: product.price_unit,
    };
  }
  return {
    price_twd: null, source: null, effective_from: null, as_of: asOf,
    customer_id: customer.id, product_id: product.id,
    product_type: product.product_type, price_unit: product.price_unit,
  };
}

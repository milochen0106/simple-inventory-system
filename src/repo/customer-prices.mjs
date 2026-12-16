// Sprint 7 SET-9：客戶別價格（客戶＋商品 → 售價，整數分；pcs 每個／set 每組）。
// 銷貨帶入順序：客戶別價格 → 商品預設售價 → 無（手動輸入）。
import { AppError } from '../errors.mjs';
import { nowIso, tx, writeAudit } from '../db.mjs';
import { getProduct } from './products.mjs';
import { getParty } from './parties.mjs';

function normalizePrice(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new AppError('客戶別售價必須是大於或等於 0 的整數（分）', 'BAD_REQUEST', { price_twd: value });
  }
  return value;
}

function normalizeId(value, field, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new AppError(`${label}必須是正整數。`, 'BAD_REQUEST', { [field]: value });
  }
  return value;
}

const SELECT = `
  select cp.*, c.name as customer_name, p.name as product_name, p.spec as product_spec,
         p.sku as product_sku, p.product_type, p.price_unit,
         p.default_sale_price_twd
    from customer_prices cp
    join customers c on c.id = cp.customer_id
    join products p on p.id = cp.product_id`;

export function listCustomerPrices(db, { customer_id = null, product_id = null } = {}) {
  const where = [];
  const params = [];
  if (customer_id != null && customer_id !== '') { where.push('cp.customer_id = ?'); params.push(Number(customer_id)); }
  if (product_id != null && product_id !== '') { where.push('cp.product_id = ?'); params.push(Number(product_id)); }
  return db.prepare(`${SELECT}${where.length ? ` where ${where.join(' and ')}` : ''} order by c.name, p.name, cp.id`).all(...params);
}

/** 新增或更新（唯一 客戶＋商品，upsert）。 */
export function upsertCustomerPrice(db, { customer_id, product_id, price_twd } = {}) {
  const customerId = normalizeId(customer_id, 'customer_id', '客戶 ID');
  const productId = normalizeId(product_id, 'product_id', '商品 ID');
  const price = normalizePrice(price_twd);
  return tx(db, () => {
    const customer = getParty(db, 'customer', customerId);
    const product = getProduct(db, productId);
    const at = nowIso();
    db.prepare(`
      insert into customer_prices (customer_id, product_id, price_twd, created_at, updated_at)
      values (?, ?, ?, ?, ?)
      on conflict(customer_id, product_id) do update set price_twd = excluded.price_twd, updated_at = excluded.updated_at
    `).run(customer.id, product.id, price, at, at);
    const row = db.prepare(`${SELECT} where cp.customer_id = ? and cp.product_id = ?`).get(customer.id, product.id);
    writeAudit(db, { action: 'upsert', table: 'customer_prices', recordId: row.id, after: row });
    return row;
  });
}

export function deleteCustomerPrice(db, id) {
  return tx(db, () => {
    const row = db.prepare(`${SELECT} where cp.id = ?`).get(Number(id));
    if (!row) throw new AppError(`找不到客戶別價格（id：${id}）`, 'NOT_FOUND', { id });
    db.prepare('delete from customer_prices where id = ?').run(row.id);
    writeAudit(db, { action: 'delete', table: 'customer_prices', recordId: row.id, before: row, after: null });
    return { ok: true };
  });
}

/**
 * 解析銷貨帶入售價：客戶別價格優先，其次商品預設售價，皆無回 null。
 * @returns {{ price_twd: number|null, source: 'customer'|'default'|null,
 *             customer_id: number, product_id: number, product_type: string, price_unit: string }}
 */
export function resolveCustomerPrice(db, customerId, productId) {
  const normalizedCustomerId = normalizeId(customerId, 'customer_id', '客戶 ID');
  const normalizedProductId = normalizeId(productId, 'product_id', '商品 ID');
  const customer = getParty(db, 'customer', normalizedCustomerId);
  const product = getProduct(db, normalizedProductId);
  const row = db.prepare(
    'select price_twd from customer_prices where customer_id = ? and product_id = ?',
  ).get(customer.id, product.id);
  if (row) {
    return {
      price_twd: Number(row.price_twd), source: 'customer',
      customer_id: customer.id, product_id: product.id,
      product_type: product.product_type, price_unit: product.price_unit,
    };
  }
  if (product.default_sale_price_twd != null) {
    return {
      price_twd: Number(product.default_sale_price_twd), source: 'default',
      customer_id: customer.id, product_id: product.id,
      product_type: product.product_type, price_unit: product.price_unit,
    };
  }
  return {
    price_twd: null, source: null,
    customer_id: customer.id, product_id: product.id,
    product_type: product.product_type, price_unit: product.price_unit,
  };
}

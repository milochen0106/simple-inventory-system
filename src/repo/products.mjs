// 商品主檔 CRUD。
//
// 庫存與移動平均成本存於 products.stock_qty / products.avg_cost_twd，
// 由進銷貨交易即時維護；商品主檔不提供任意直接改庫存/平均成本的公開 API。
import { AppError } from '../errors.mjs';
import { nowIso, tx, writeAudit } from '../db.mjs';

const PRICE_UNITS = new Set(['pcs', 'set', '100pcs']);

function requireName(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AppError('品名不可空白', 'BAD_REQUEST');
  }
  return value.trim();
}

function normalizePriceUnit(value) {
  const unit = value ?? 'pcs';
  if (!PRICE_UNITS.has(unit)) {
    throw new AppError(
      `計價單位「${unit}」不正確，必須是 pcs（每個）或 100pcs（每百個）`,
      'BAD_REQUEST',
      { price_unit: unit },
    );
  }
  return unit;
}

function normalizeSafetyStock(value) {
  const stock = value ?? 0;
  if (typeof stock !== 'number' || !Number.isFinite(stock) || stock < 0) {
    throw new AppError(
      '安全庫存必須是大於或等於 0 的數字',
      'BAD_REQUEST',
      { safety_stock: value },
    );
  }
  return stock;
}

function normalizeIsActive(value) {
  if (value !== 0 && value !== 1) {
    throw new AppError(
      '啟用狀態必須是 0（停用）或 1（啟用）',
      'BAD_REQUEST',
      { is_active: value },
    );
  }
  return value;
}

function optionalText(value) {
  if (value == null || value === '') return null;
  return String(value);
}

function productSelect() {
  return `select p.*,
                 (select pi.unit_price_cny
                    from purchase_items pi
                    join purchases pch on pch.id = pi.purchase_id
                   where pi.product_id = p.id
                   order by pch.date desc, pch.id desc, pi.id desc
                   limit 1) as recent_purchase_price,
                 (select si.unit_price_twd
                    from sale_items si
                    join sales sl on sl.id = si.sale_id
                   where si.product_id = p.id
                   order by sl.date desc, sl.id desc, si.id desc
                   limit 1) as recent_sale_price
            from products p`;
}

const PRODUCT_SORT = Object.freeze({
  name: 'p.name',
  stock_qty: 'p.stock_qty',
  updated_at: 'p.updated_at',
  id: 'p.id',
});

/**
 * 列出商品。q 對品名 / 規格 / 材質 / 備註做 LIKE 模糊比對。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ q?: string, material?: string, low?: boolean, includeInactive?: boolean, sort?: string, dir?: string }} [opts]
 */
export function listProducts(db, {
  q = '',
  material = '',
  low = false,
  includeInactive = false,
  sort = '',
  dir = '',
} = {}) {
  const where = [];
  const params = [];

  if (!includeInactive) where.push('p.is_active = 1');

  if (material) {
    where.push('p.material = ?');
    params.push(material);
  }

  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) {
    const like = `%${keyword}%`;
    where.push('(p.name like ? or p.spec like ? or p.material like ? or p.note like ?)');
    params.push(like, like, like, like);
  }

  if (low) {
    where.push('p.stock_qty < p.safety_stock');
  }

  // 當 stock_qty = 0 時，標記為「缺貨」而非僅顯示 0
  // 此處透過 where 子句進一步簽注：下游 renderProducts 會根據 isLow 標記顯示特別狀態
  // 若要顯示「缺貨」標籤，在 buildProductRows 中檢查 stock_qty === 0

  const sortKey = typeof sort === 'string' ? sort.trim() : '';
  const sortCol = PRODUCT_SORT[sortKey];
  const direction = String(dir ?? '').toLowerCase() === 'desc' ? 'desc' : 'asc';
  const orderBy = sortCol ? `${sortCol} ${direction}, p.id asc` : 'p.id asc';

  const sql = `${productSelect()}${where.length ? ` where ${where.join(' and ')}` : ''} order by ${orderBy}`;
  return db.prepare(sql).all(...params);
}

/**
 * 取得單一商品（含 stock_qty）。找不到丟 NOT_FOUND。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function getProduct(db, id) {
  const row = db.prepare(`${productSelect()} where p.id = ?`).get(id);
  if (!row) {
    throw new AppError(`找不到商品（id：${id}）`, 'NOT_FOUND', { id });
  }
  return row;
}

/**
 * 新增商品，回傳新 id。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ name: string, spec?: string|null, material?: string|null,
 *           price_unit?: 'pcs'|'100pcs', safety_stock?: number, note?: string|null }} data
 */
export function createProduct(db, data = {}) {
  const name = requireName(data.name);
  const priceUnit = normalizePriceUnit(data.price_unit);
  const safetyStock = normalizeSafetyStock(data.safety_stock);

  return tx(db, () => {
    const result = db.prepare(
      `insert into products (name, spec, material, price_unit, safety_stock, note, is_active)
            values (?, ?, ?, ?, ?, ?, 1)`,
    ).run(
      name,
      optionalText(data.spec),
      optionalText(data.material),
      priceUnit,
      safetyStock,
      optionalText(data.note),
    );
    const id = Number(result.lastInsertRowid);
    writeAudit(db, { action: 'create', table: 'products', recordId: id, after: getProduct(db, id) });
    return id;
  });
}

/**
 * 更新商品。支援部分更新（例如只切換 is_active）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {object} data
 */
export function updateProduct(db, id, data = {}) {
  return tx(db, () => {
  // 先確認存在，讓 NOT_FOUND 與「更新 0 列」的語意一致。
  const before = getProduct(db, id);

  const sets = [];
  const params = [];

  if (Object.hasOwn(data, 'name')) {
    sets.push('name = ?');
    params.push(requireName(data.name));
  }
  if (Object.hasOwn(data, 'spec')) {
    sets.push('spec = ?');
    params.push(optionalText(data.spec));
  }
  if (Object.hasOwn(data, 'material')) {
    sets.push('material = ?');
    params.push(optionalText(data.material));
  }
  if (Object.hasOwn(data, 'price_unit')) {
    sets.push('price_unit = ?');
    params.push(normalizePriceUnit(data.price_unit));
  }
  if (Object.hasOwn(data, 'safety_stock')) {
    sets.push('safety_stock = ?');
    params.push(normalizeSafetyStock(data.safety_stock));
  }
  if (Object.hasOwn(data, 'note')) {
    sets.push('note = ?');
    params.push(optionalText(data.note));
  }
  if (Object.hasOwn(data, 'is_active')) {
    sets.push('is_active = ?');
    params.push(normalizeIsActive(data.is_active));
  }

  if (sets.length === 0) return before;

  sets.push('updated_at = ?');
  params.push(nowIso(), id);

  db.prepare(`update products set ${sets.join(', ')} where id = ?`).run(...params);
  const after = getProduct(db, id);
  writeAudit(db, { action: 'update', table: 'products', recordId: id, before, after });
  return after;
  });
}

/**
 * 刪除商品。有進貨或銷貨明細引用時不可刪除，只能停用。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function deleteProduct(db, id) {
  tx(db, () => {
    const before = getProduct(db, id);
    const purchaseRefs = Number(
      db.prepare('select count(*) as c from purchase_items where product_id = ?').get(id).c,
    );
    if (purchaseRefs > 0) {
      throw new AppError('此商品已有進貨紀錄，不能刪除，請改為停用', 'CONFLICT', { id });
    }

    const saleRefs = Number(
      db.prepare('select count(*) as c from sale_items where product_id = ?').get(id).c,
    );
    if (saleRefs > 0) {
      throw new AppError('此商品已有銷貨紀錄，不能刪除，請改為停用', 'CONFLICT', { id });
    }

    db.prepare('delete from products where id = ?').run(id);
    writeAudit(db, { action: 'delete', table: 'products', recordId: id, before, after: null });
  });
}

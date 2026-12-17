// 商品主檔 CRUD（D7：SKU 編號與主檔去重）。
//
// 庫存與移動平均成本存於 products.stock_qty / products.avg_cost_milli，
// 由進銷貨交易即時維護；商品主檔不提供任意直接改庫存/平均成本的公開 API。
//
// SKU 規則（D7）：
//   - 格式 3–32 字元，僅英數與連字號，儲存時轉大寫；不符回 400 SKU_INVALID。
//   - 建立時留空 → 自動產生 `SKU-000001` 起的流水號（D7-T4 決策，見 README）。
//   - 有交易紀錄（進貨／銷貨／庫存調整）的商品，SKU 不可變更。
//   - barcode 唯一，允許多個 NULL；留空即 NULL。
// 正規化鍵（D7）：(name, spec, material) 經 normalizeProductKey（全半形統一、
// 連續空白合併、大小寫不敏感）後比對，原始值原樣儲存。應用層先擋
// （409 PRODUCT_DUPLICATE），資料庫唯一索引為最後防線。
import { AppError } from '../errors.mjs';
import { nowIso, tx, writeAudit } from '../db.mjs';
import { decimalPlaces, mulDivHalfUp, normalizeProductKey, qtyToMilli } from '../../shared/domain.mjs';

// 供 HTTP 層（CSV 匯入）經 repo 物件取用。
export { normalizeProductKey };
import { rebuildInventory } from './inventory.mjs';
import {
  assertItemCount, assertTextLength,
  MAX_CODE_LENGTH, MAX_NAME_LENGTH, MAX_NOTE_LENGTH, MAX_SPEC_LENGTH,
} from './text-limits.mjs';
import { pagedQuery } from './pagination.mjs';
import { assertMoneyBound, assertQtyBound, MAX_UNIT_PRICE_CENTS } from './guards.mjs';

const PRICE_UNITS = new Set(['pcs', 'set']);
const PRODUCT_TYPES = new Set(['part', 'set']);
const SKU_PATTERN = /^[A-Z0-9-]{3,32}$/;

/**
 * SKU 正規化：留空回傳 null（由呼叫端自動產生，D7-T4）；
 * 有值則轉大寫並驗證格式，不符回 400 SKU_INVALID。
 */
export function normalizeSku(value) {
  if (value == null || String(value).trim() === '') return null;
  const sku = String(value).trim().toUpperCase();
  if (!SKU_PATTERN.test(sku)) {
    throw new AppError(
      `SKU「${value}」格式不正確：須為 3–32 字元，僅可使用英文字母、數字與連字號。`,
      'SKU_INVALID',
      { sku: value },
    );
  }
  return sku;
}

/** 條碼正規化：留空回傳 null（允許多個 NULL），否則去頭尾空白。 */
export function normalizeBarcode(value) {
  if (value == null || String(value).trim() === '') return null;
  assertTextLength(String(value).trim(), '條碼', MAX_CODE_LENGTH);
  return String(value).trim();
}

/** 自動產生 SKU：`SKU-` + 六位流水號，取第一個未被使用的編號。 */
export function generateSku(db) {
  let n = Number(db.prepare('select count(*) as c from products').get().c) + 1;
  for (;;) {
    const sku = `SKU-${String(n).padStart(6, '0')}`;
    if (!db.prepare('select 1 from products where sku = ?').get(sku)) return sku;
    n++;
  }
}

/**
 * 商品是否有交易紀錄（進貨／銷貨／庫存調整任一）。
 * 有紀錄者 SKU 不可變更（D7），刪除亦受限。
 */
export function hasTransactionHistory(db, productId) {
  for (const table of ['purchase_items', 'sale_items', 'inventory_adjustments', 'return_items']) {
    const row = db.prepare(`select count(*) as c from ${table} where product_id = ?`).get(productId);
    if (Number(row.c) > 0) return true;
  }
  for (const table of ['sale_item_components', 'return_item_components']) {
    const row = db.prepare(`select count(*) as c from ${table} where component_product_id = ?`).get(productId);
    if (Number(row.c) > 0) return true;
  }
  return false;
}

/**
 * 兩層去重檢查（應用層）。excludeId 供更新時排除自己。
 * 正規化鍵重複 → 409 PRODUCT_DUPLICATE（含既有商品 SKU 與品名）；
 * SKU 重複 → 409 SKU_DUPLICATE；條碼重複 → 409 CONFLICT。
 */
export function assertNoDuplicate(db, { name, spec, material, sku, barcode, excludeId = null, activeOnly = false } = {}) {
  const normKey = normalizeProductKey(name, spec, material);
  const existing = db.prepare(
    `select id, sku, name from products where norm_key = ? and id != ?${activeOnly ? ' and is_active = 1' : ''}`,
  ).get(normKey, excludeId ?? -1);
  if (existing) {
    throw new AppError(
      `商品「${name}」與既有商品「${existing.name}」（SKU：${existing.sku ?? '未編號'}）重複，`
      + '請使用既有商品或先合併重複主檔。',
      'PRODUCT_DUPLICATE',
      { existing_id: existing.id, existing_sku: existing.sku, existing_name: existing.name, norm_key: normKey },
    );
  }
  if (sku) {
    const skuRow = db.prepare('select id, name from products where sku = ? and id != ?').get(sku, excludeId ?? -1);
    if (skuRow) {
      throw new AppError(
        `SKU「${sku}」已被商品「${skuRow.name}」使用，請更換編號。`,
        'SKU_DUPLICATE',
        { sku, existing_id: skuRow.id, existing_name: skuRow.name },
      );
    }
  }
  if (barcode) {
    const barcodeRow = db.prepare('select id, name from products where barcode = ? and id != ?').get(barcode, excludeId ?? -1);
    if (barcodeRow) {
      throw new AppError(
        `條碼「${barcode}」已被商品「${barcodeRow.name}」使用，請更換條碼。`,
        'CONFLICT',
        { barcode, existing_id: barcodeRow.id, existing_name: barcodeRow.name },
      );
    }
  }
  return normKey;
}

function requireName(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AppError('品名不可空白', 'BAD_REQUEST');
  }
  assertTextLength(value.trim(), '品名', MAX_NAME_LENGTH);
  return value.trim();
}

function normalizePriceUnit(value) {
  const unit = value ?? 'pcs';
  if (!PRICE_UNITS.has(unit)) {
    throw new AppError(
      `計價單位「${unit}」不正確，必須是 pcs（零件每個）或 set（套件每組）；100pcs 已移除`,
      'BAD_REQUEST',
      { price_unit: unit },
    );
  }
  return unit;
}

/**
 * 商品類型（SET-1）：part 零件／set 套件。相容舊 price_unit 寫法：
 * price_unit='set' → set、'pcs' → part；兩者同時給且不一致回 400。
 */
export function normalizeProductType(data = {}, fallback = 'part') {
  let type = data.product_type ?? null;
  if (type != null && !PRODUCT_TYPES.has(type)) {
    throw new AppError(
      `商品類型「${type}」不正確，必須是 part（零件）或 set（套件）`,
      'BAD_REQUEST',
      { product_type: type },
    );
  }
  if (data.price_unit != null) {
    const unit = normalizePriceUnit(data.price_unit);
    const fromUnit = unit === 'set' ? 'set' : 'part';
    if (type != null && type !== fromUnit) {
      throw new AppError(
        `商品類型「${type}」與計價單位「${unit}」不一致（part=pcs、set=set）`,
        'BAD_REQUEST',
        { product_type: type, price_unit: unit },
      );
    }
    type = fromUnit;
  }
  return type ?? fallback;
}

export function priceUnitForType(productType) {
  return productType === 'set' ? 'set' : 'pcs';
}

function normalizeDefaultSalePrice(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new AppError('預設售價必須是大於或等於 0 的整數（分）或留空', 'BAD_REQUEST', { default_sale_price_twd: value });
  }
  return assertMoneyBound(value, '預設售價', {
    max: MAX_UNIT_PRICE_CENTS, field: 'default_sale_price_twd',
  });
}

/**
 * 驗證 set 組成清單（SET-2）：零件必須是 part、不可含 set 本身或另一 set、
 * 不可重複、每組用量為正數且最多 3 位小數。回傳正規化陣列（依輸入順序）。
 */
export function normalizeComponents(db, components, { setProductId = null } = {}) {
  if (!Array.isArray(components)) {
    throw new AppError('set 組成必須是陣列（零件＋每組用量）', 'BAD_REQUEST', { components });
  }
  assertItemCount(components, 'set 組成明細');
  const seen = new Set();
  return components.map((raw, index) => {
    const item = raw ?? {};
    const componentId = Number(item.component_product_id ?? item.product_id);
    if (!Number.isInteger(componentId) || componentId <= 0) {
      throw new AppError(`組成第 ${index + 1} 列請選擇有效零件`, 'BAD_REQUEST', { index: index + 1 });
    }
    if (setProductId != null && componentId === Number(setProductId)) {
      throw new AppError('set 組成不可包含 set 本身', 'BAD_REQUEST', { component_product_id: componentId });
    }
    if (seen.has(componentId)) {
      throw new AppError('set 組成零件不可重複，請合併用量', 'BAD_REQUEST', { component_product_id: componentId });
    }
    seen.add(componentId);
    const qty = item.qty_per_set ?? item.qty;
    if (typeof qty === 'number' && Number.isFinite(qty) && qty > 0) {
      assertQtyBound(qty, `組成第 ${index + 1} 列每組用量`);
    }
    if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0 || decimalPlaces(qty) > 3) {
      throw new AppError(
        `組成第 ${index + 1} 列每組用量必須是大於 0 且最多 3 位小數的數字`,
        'BAD_REQUEST',
        { index: index + 1, qty_per_set: qty },
      );
    }
    const component = db.prepare('select id, name, product_type from products where id = ?').get(componentId);
    if (!component) {
      throw new AppError(`找不到組成零件（id：${componentId}）`, 'NOT_FOUND', { component_product_id: componentId });
    }
    if (component.product_type !== 'part') {
      throw new AppError(
        `組成零件「${component.name}」是 set 套件，組成只能包含零件（part），不可巢狀`,
        'BAD_REQUEST',
        { component_product_id: componentId },
      );
    }
    return { component_product_id: componentId, qty_per_set: qty };
  });
}

/** set 商品的組成（含零件庫存/成本），part 回空陣列。 */
export function getSetComponents(db, setProductId) {
  return db.prepare(`
    select sc.id, sc.set_product_id, sc.component_product_id, sc.qty_per_set,
           p.name as component_name, p.spec as component_spec, p.sku as component_sku,
           p.stock_qty as component_stock_qty, p.avg_cost_milli as component_avg_cost_milli,
           p.is_active as component_is_active
      from set_components sc
      join products p on p.id = sc.component_product_id
     where sc.set_product_id = ?
     order by sc.id
  `).all(setProductId).map((row) => ({
    ...row,
    qty_per_set: Number(row.qty_per_set),
    component_stock_qty: Number(row.component_stock_qty),
    component_avg_cost_milli: Number(row.component_avg_cost_milli),
    // 該零件單獨可支應組數（千分位整數除法，向下取整）
    buildable_by_component: Math.floor(
      qtyToMilli(Number(row.component_stock_qty), '庫存') / qtyToMilli(Number(row.qty_per_set), '每組用量'),
    ),
  }));
}

/** 可組數 = min(零件庫存 ÷ 每組用量) 向下取整；無組成回 0。 */
export function buildableQty(components) {
  if (!components?.length) return 0;
  return Math.min(...components.map((c) => c.buildable_by_component));
}

/** 商品列補上 set 組成/摘要/可組數（SET-3）；part 組成為空、可組數 null。 */
export function enrichProduct(db, row) {
  if (!row) return row;
  if (row.product_type !== 'set') {
    return { ...row, components: [], component_summary: '', buildable_qty: null };
  }
  const components = getSetComponents(db, row.id);
  return {
    ...row,
    components,
    component_summary: components.map((c) => `${c.component_name}×${c.qty_per_set}`).join('、'),
    buildable_qty: buildableQty(components),
  };
}

function replaceSetComponents(db, setProductId, components) {
  db.prepare('delete from set_components where set_product_id = ?').run(setProductId);
  const insert = db.prepare(
    'insert into set_components (set_product_id, component_product_id, qty_per_set) values (?, ?, ?)',
  );
  for (const c of components) insert.run(setProductId, c.component_product_id, c.qty_per_set);
}

function normalizeSafetyStock(value) {
  const stock = value ?? 0;
  if (typeof stock === 'number' && Number.isFinite(stock) && stock >= 0) {
    assertQtyBound(stock, '安全庫存');
  }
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

function optionalText(value, label = '備註', max = MAX_NOTE_LENGTH) {
  if (value == null || value === '') return null;
  assertTextLength(value, label, max);
  return String(value);
}

function productSelect() {
  return `select p.*,
                 (select pi.unit_price_twd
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
  sku: 'p.sku',
});

/**
 * 列出商品。q 對品名 / 規格 / 材質 / 備註做 LIKE 模糊比對，
 * 對 SKU / 條碼亦比對（精確編號可直接查到）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ q?: string, material?: string, low?: boolean, includeInactive?: boolean, sort?: string, dir?: string }} [opts]
 */
export function listProducts(db, {
  q = '',
  material = '',
  product_type = '',
  low = false,
  includeInactive = false,
  sort = '',
  dir = '',
  page,
  page_size,
} = {}) {
  const where = [];
  const params = [];

  if (!includeInactive) where.push('p.is_active = 1');

  if (material) {
    where.push('p.material = ?');
    params.push(material);
  }

  if (product_type) {
    if (!PRODUCT_TYPES.has(product_type)) {
      throw new AppError(`商品類型「${product_type}」不正確，必須是 part 或 set`, 'BAD_REQUEST', { product_type });
    }
    where.push('p.product_type = ?');
    params.push(product_type);
  }

  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) {
    // 空白分詞、跨欄 AND：「油封 TC」應同時命中品名「油封」與規格「TC …」，
    // 不能把含空格的完整字串當單一 LIKE 子字串（品名/規格分欄時必然查無）。
    for (const token of keyword.split(/\s+/)) {
      const like = `%${token.replace(/[%_\\]/g, '\\$&')}%`;
      where.push("(p.name like ? escape '\\' or p.spec like ? escape '\\' or p.material like ? escape '\\' or p.note like ? escape '\\' or p.sku like ? escape '\\' or p.barcode like ? escape '\\')");
      params.push(like, like, like, like, like, like);
    }
  }

  if (low) {
    where.push("p.product_type = 'part' and p.stock_qty < p.safety_stock");
  }

  // 當 stock_qty = 0 時，標記為「缺貨」而非僅顯示 0
  // 此處透過 where 子句進一步簽注：下游 renderProducts 會根據 isLow 標記顯示特別狀態
  // 若要顯示「缺貨」標籤，在 buildProductRows 中檢查 stock_qty === 0

  const sortKey = typeof sort === 'string' ? sort.trim() : '';
  const sortCol = PRODUCT_SORT[sortKey];
  const direction = String(dir ?? '').toLowerCase() === 'desc' ? 'desc' : 'asc';
  const orderBy = sortCol ? `${sortCol} ${direction}, p.id asc` : 'p.id asc';

  const whereSql = where.length ? ` where ${where.join(' and ')}` : '';
  const sql = `${productSelect()}${whereSql} order by ${orderBy}`;
  const result = pagedQuery(db, {
    countSql: `select count(*) as c from products p${whereSql}`,
    sql, params, page, pageSize: page_size,
  });
  // pagedQuery 無分頁參數時回傳陣列（CSV 匯出等舊呼叫端），有分頁時回 {rows,...}。
  if (Array.isArray(result)) return result.map((row) => enrichProduct(db, row));
  return { ...result, rows: result.rows.map((row) => enrichProduct(db, row)) };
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
  return enrichProduct(db, row);
}

/** 以 SKU 精確查找商品；找不到丟 NOT_FOUND。 */
export function getProductBySku(db, sku) {
  const normalized = normalizeSku(sku);
  if (!normalized) throw new AppError('請提供有效的 SKU。', 'SKU_INVALID', { sku });
  const row = db.prepare(`${productSelect()} where p.sku = ?`).get(normalized);
  if (!row) {
    throw new AppError(`找不到 SKU 為「${normalized}」的商品`, 'NOT_FOUND', { sku: normalized });
  }
  return enrichProduct(db, row);
}

/**
 * 新增商品，回傳新 id。SKU 留空時自動產生（D7-T4）。
 * set 套件必須同時帶 components 組成清單且至少一個零件（與 UI 一致，
 * 空組成 set 不可建檔）；set 不建庫存。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ name: string, spec?: string|null, material?: string|null,
 *           product_type?: 'part'|'set', price_unit?: 'pcs'|'set',
 *           default_sale_price_twd?: number|null,
 *           components?: Array<{component_product_id:number, qty_per_set:number}>,
 *           safety_stock?: number, note?: string|null,
 *           sku?: string|null, barcode?: string|null }} data
 */
export function createProduct(db, data = {}) {
  const name = requireName(data.name);
  const spec = optionalText(data.spec, '規格', MAX_SPEC_LENGTH);
  const material = optionalText(data.material, '材質', MAX_SPEC_LENGTH);
  const productType = normalizeProductType(data);
  const defaultSalePrice = normalizeDefaultSalePrice(data.default_sale_price_twd);
  const safetyStock = productType === 'set' ? 0 : normalizeSafetyStock(data.safety_stock);
  const sku = normalizeSku(data.sku);
  const barcode = normalizeBarcode(data.barcode);
  if (productType === 'part' && data.components?.length) {
    throw new AppError('零件（part）不可設定 set 組成', 'BAD_REQUEST', { product_type: productType });
  }

  return tx(db, () => {
    const components = productType === 'set'
      ? normalizeComponents(db, data.components ?? []) : [];
    if (productType === 'set' && components.length === 0) {
      throw new AppError(
        'set 套件請至少設定一個組成零件，空組成 set 不可建檔。',
        'BAD_REQUEST',
        { product_type: productType },
      );
    }
    const finalSku = sku ?? generateSku(db);
    const normKey = assertNoDuplicate(db, { name, spec, material, sku: finalSku, barcode });
    const result = db.prepare(
      `insert into products (name, spec, material, product_type, price_unit, default_sale_price_twd, safety_stock, note, is_active, sku, barcode, norm_key)
            values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(
      name, spec, material, productType, priceUnitForType(productType),
      defaultSalePrice, safetyStock, optionalText(data.note), finalSku, barcode, normKey,
    );
    const id = Number(result.lastInsertRowid);
    if (components.length) replaceSetComponents(db, id, components);
    writeAudit(db, { action: 'create', table: 'products', recordId: id, after: getProduct(db, id) });
    return id;
  });
}

/**
 * 更新商品。支援部分更新（例如只切換 is_active）。
 * 品名／規格／材質變更時重新計算正規化鍵並檢查重複；
 * SKU 有交易紀錄者不可變更，無紀錄者可變更（寫入稽核）；
 * SKU 欄位留空視為不變更（不清除既有編號）。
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
  let componentsChanged = false;

  const nextName = Object.hasOwn(data, 'name') ? requireName(data.name) : before.name;
  const nextSpec = Object.hasOwn(data, 'spec') ? optionalText(data.spec, '規格', MAX_SPEC_LENGTH) : before.spec;
  const nextMaterial = Object.hasOwn(data, 'material') ? optionalText(data.material, '材質', MAX_SPEC_LENGTH) : before.material;
  const nextNormKey = normalizeProductKey(nextName, nextSpec, nextMaterial);

  if (Object.hasOwn(data, 'name')) {
    sets.push('name = ?');
    params.push(nextName);
  }
  if (Object.hasOwn(data, 'spec')) {
    sets.push('spec = ?');
    params.push(nextSpec);
  }
  if (Object.hasOwn(data, 'material')) {
    sets.push('material = ?');
    params.push(nextMaterial);
  }
  if (Object.hasOwn(data, 'name') || Object.hasOwn(data, 'spec') || Object.hasOwn(data, 'material')) {
    assertNoDuplicate(db, { name: nextName, spec: nextSpec, material: nextMaterial, excludeId: id });
    sets.push('norm_key = ?');
    params.push(nextNormKey);
  }
  if (Object.hasOwn(data, 'sku')) {
    const nextSku = normalizeSku(data.sku);
    if (nextSku != null && nextSku !== before.sku) {
      if (hasTransactionHistory(db, id)) {
        throw new AppError(
          `商品「${before.name}」已有交易紀錄，SKU「${before.sku}」不可變更。`,
          'CONFLICT',
          { id, sku: before.sku },
        );
      }
      assertNoDuplicate(db, { name: nextName, spec: nextSpec, material: nextMaterial, sku: nextSku, excludeId: id });
      sets.push('sku = ?');
      params.push(nextSku);
    }
  }
  if (Object.hasOwn(data, 'barcode')) {
    const nextBarcode = normalizeBarcode(data.barcode);
    if (nextBarcode !== before.barcode) {
      assertNoDuplicate(db, { name: nextName, spec: nextSpec, material: nextMaterial, barcode: nextBarcode, excludeId: id });
      sets.push('barcode = ?');
      params.push(nextBarcode);
    }
  }
  // Sprint 7：商品類型有交易紀錄或庫存後不可變更（比照 SKU / D12）；
  // 組成清單可隨時修改（銷貨快照不受影響）。
  const typeProvided = Object.hasOwn(data, 'product_type') || Object.hasOwn(data, 'price_unit');
  const nextType = typeProvided ? normalizeProductType(data, before.product_type) : before.product_type;
  if (nextType !== before.product_type) {
    if (hasTransactionHistory(db, id) || Number(before.stock_qty) !== 0) {
      throw new AppError(
        `商品「${before.name}」已有交易紀錄或庫存，商品類型不可變更。`,
        'CONFLICT',
        { id, product_type: before.product_type },
      );
    }
    if (nextType === 'part') {
      // set 轉 part：組成一併清除。
      db.prepare('delete from set_components where set_product_id = ?').run(id);
    } else {
      // part 轉 set：若此零件已被其他 set 引用為組成，轉型會使組成指向 set（違反巢狀規則）。
      const referencedBy = db.prepare(
        `select p.name from set_components sc join products p on p.id = sc.set_product_id
          where sc.component_product_id = ? order by p.id limit 1`,
      ).get(id);
      if (referencedBy) {
        throw new AppError(
          `商品「${before.name}」已是 set「${referencedBy.name}」的組成零件，不可改為 set 套件，請先自該 set 組成移除。`,
          'CONFLICT',
          { id, referenced_by_set: referencedBy.name },
        );
      }
      // part 轉 set 必須在同一次更新帶入組成，避免產生空組成 set。
      if (!Object.hasOwn(data, 'components')) {
        throw new AppError(
          '改為 set 套件時請至少設定一個組成零件，空組成 set 不可建檔。',
          'BAD_REQUEST',
          { id, product_type: nextType },
        );
      }
    }
    sets.push('product_type = ?', 'price_unit = ?');
    params.push(nextType, priceUnitForType(nextType));
    if (nextType === 'set') { sets.push('safety_stock = 0', 'stock_qty = 0', 'avg_cost_milli = 0'); }
  }
  if (Object.hasOwn(data, 'components')) {
    if (nextType !== 'set') {
      // part（或 set 轉 part）帶空陣列視為無組成，不擋；帶實際組成才擋。
      if (Array.isArray(data.components) && data.components.length === 0) {
        // no-op：set 轉 part 已於上方清除組成。
      } else {
        throw new AppError('零件（part）不可設定 set 組成', 'BAD_REQUEST', { product_type: nextType });
      }
    } else {
      const components = normalizeComponents(db, data.components, { setProductId: id });
      if (components.length === 0) {
        throw new AppError(
          'set 套件請至少設定一個組成零件，組成不可清空（若不再使用請改為停用或轉為零件）。',
          'BAD_REQUEST',
          { id, product_type: nextType },
        );
      }
      replaceSetComponents(db, id, components);
      componentsChanged = true;
    }
  }
  if (Object.hasOwn(data, 'default_sale_price_twd')) {
    sets.push('default_sale_price_twd = ?');
    params.push(normalizeDefaultSalePrice(data.default_sale_price_twd));
  }
  if (Object.hasOwn(data, 'safety_stock') && nextType !== 'set') {
    sets.push('safety_stock = ?');
    params.push(normalizeSafetyStock(data.safety_stock));
  }
  if (Object.hasOwn(data, 'note')) {
    sets.push('note = ?');
    params.push(optionalText(data.note));
  }
  if (Object.hasOwn(data, 'is_active')) {
    const nextActive = normalizeIsActive(data.is_active);
    // 中-6：重新啟用已合併/停用的重複商品前檢查啟用中同 norm_key，
    // 回 409 PRODUCT_DUPLICATE 而非撞唯一索引 raw SQLITE 錯誤。
    if (nextActive === 1 && Number(before.is_active) !== 1) {
      assertNoDuplicate(db, {
        name: nextName, spec: nextSpec, material: nextMaterial,
        excludeId: id, activeOnly: true,
      });
    }
    sets.push('is_active = ?');
    params.push(nextActive);
  }

  if (sets.length === 0 && !componentsChanged) return before;

  sets.push('updated_at = ?');
  params.push(nowIso(), id);

  db.prepare(`update products set ${sets.join(', ')} where id = ?`).run(...params);
  const after = getProduct(db, id);
  writeAudit(db, { action: 'update', table: 'products', recordId: id, before, after });
  return after;
  });
}

/**
 * 刪除商品。有進貨、銷貨或庫存調整明細引用時不可刪除，只能停用。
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

    const adjustmentRefs = Number(
      db.prepare('select count(*) as c from inventory_adjustments where product_id = ?').get(id).c,
    );
    if (adjustmentRefs > 0) {
      throw new AppError('此商品已有庫存調整紀錄，不能刪除，請改為停用', 'CONFLICT', { id });
    }

    const returnRefs = Number(
      db.prepare('select count(*) as c from return_items where product_id = ?').get(id).c,
    );
    if (returnRefs > 0) {
      throw new AppError('此商品已有退貨紀錄，不能刪除，請改為停用', 'CONFLICT', { id });
    }
    const componentRefs = db.prepare(
      `select p.name from set_components sc join products p on p.id = sc.set_product_id
        where sc.component_product_id = ? order by p.id limit 1`,
    ).get(id);
    if (componentRefs) {
      throw new AppError(
        `此零件是 set「${componentRefs.name}」的組成，不能刪除，請先自組成移除或改為停用`,
        'CONFLICT', { id },
      );
    }
    const snapshotRefs = Number(db.prepare(
      `select (select count(*) from sale_item_components where component_product_id = ?)
            + (select count(*) from return_item_components where component_product_id = ?) as c`,
    ).get(id, id).c);
    if (snapshotRefs > 0) {
      throw new AppError('此零件已有 set 銷貨／退貨組成快照紀錄，不能刪除，請改為停用', 'CONFLICT', { id });
    }

    db.prepare('delete from products where id = ?').run(id);
    writeAudit(db, { action: 'delete', table: 'products', recordId: id, before, after: null });
  });
}

/**
 * 列出正規化鍵重複的商品群組（合併前的人工確認清單）。
 * 每組含 norm_key 與該組全部商品（id 順序）。
 */
export function findDuplicateGroups(db) {
  const groups = db.prepare(`
    select norm_key, count(*) as c from products
     where norm_key is not null and is_active = 1 group by norm_key having c > 1 order by norm_key
  `).all();
  return groups.map((g) => ({
    norm_key: g.norm_key,
    products: db.prepare('select * from products where norm_key = ? order by id').all(g.norm_key),
  }));
}

function totalQtyMilli(db) {
  const row = db.prepare('select coalesce(sum(cast(round(stock_qty * 1000) as integer)), 0) as total from products').get();
  return Number(row.total);
}

/**
 * 合併重複商品（D7）：同一正規化鍵群組內，保留一個主檔，其餘停用。
 * set 合併另要求重複 set 組成與主檔完全一致（不一致回 409 擋下），
 * 合併後保留主檔組成。全部明細（進貨／銷貨／庫存調整）改指主檔，合併商品絕不直接刪除，
 * 備註寫入「已合併至 SKU：X」。合併後重播庫存，全庫總數量必須守恆，
 * 平均成本差異列入合併報告供人工確認，不默默接受。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} masterId 保留的主檔 id
 * @param {number[]} duplicateIds 要合併進主檔的商品 id
 * @returns {{ master_id: number, master_sku: string, merged: Array,
 *   total_qty_before: number, total_qty_after: number,
 *   avg_cost_milli_before: number, avg_cost_milli_after: number }}
 */
export function mergeProducts(db, masterId, duplicateIds = []) {
  if (!Array.isArray(duplicateIds) || duplicateIds.length === 0) {
    throw new AppError('請指定至少一個要合併的商品。', 'BAD_REQUEST', { master_id: masterId });
  }
  const uniqueDuplicates = [...new Set(duplicateIds.map(Number))];
  if (uniqueDuplicates.includes(Number(masterId))) {
    throw new AppError('主檔本身不可列入合併對象。', 'BAD_REQUEST', { master_id: masterId });
  }

  return tx(db, () => {
    const master = getProduct(db, masterId);
    const merged = uniqueDuplicates.map((id) => getProduct(db, id));
    if (merged.some((d) => d.product_type !== master.product_type)) {
      throw new AppError('商品類型不同（零件／set 套件）不可合併。', 'BAD_REQUEST', { master_id: masterId });
    }
    for (const dup of merged) {
      if (dup.norm_key !== master.norm_key) {
        throw new AppError(
          `商品「${dup.name}」與主檔「${master.name}」不是同一重複群組，無法合併。`,
          'BAD_REQUEST',
          { master_id: masterId, duplicate_id: dup.id },
        );
      }
    }

    // set 合併前提：重複 set 與主檔是同一套件的完整組成，組成必須完全一致
    // （同零件、同每組用量）才可合併並保留主檔組成；不一致代表兩者實際是
    // 不同套件或組成已分歧，擋下人工處理，絕不相加用量（相同組成會翻倍）。
    // 全部重複對象先檢核完才動任何資料，擋下時不留半套變更（另有交易回滾）。
    const compositionOf = (setId) => new Map(
      db.prepare('select component_product_id, qty_per_set from set_components where set_product_id = ?')
        .all(setId)
        .map((row) => [Number(row.component_product_id), qtyToMilli(Number(row.qty_per_set), '每組用量')]),
    );
    if (master.product_type === 'set') {
      const masterComposition = compositionOf(masterId);
      for (const dup of merged) {
        const dupComposition = compositionOf(dup.id);
        const identical = dupComposition.size === masterComposition.size
          && [...masterComposition].every(([componentId, qtyMilli]) => dupComposition.get(componentId) === qtyMilli);
        if (!identical) {
          throw new AppError(
            `重複 set「${dup.name}」（SKU：${dup.sku}）與主檔 set「${master.name}」（SKU：${master.sku}）組成不一致，無法合併；`
            + '請先確認兩者組成（零件與每組用量）完全相同，或人工調整組成後再合併。',
            'CONFLICT',
            {
              master_id: masterId,
              duplicate_id: dup.id,
              master_components: [...masterComposition].map(([component_product_id, qtyMilli]) => (
                { component_product_id, qty_per_set: qtyMilli / 1000 }
              )),
              duplicate_components: [...dupComposition].map(([component_product_id, qtyMilli]) => (
                { component_product_id, qty_per_set: qtyMilli / 1000 }
              )),
            },
          );
        }
      }
    }

    const totalBefore = totalQtyMilli(db);
    const avgCostBefore = Number(master.avg_cost_milli);
    const mergedInfo = merged.map((dup) => ({
      id: dup.id, sku: dup.sku, name: dup.name,
      stock_qty: Number(dup.stock_qty), avg_cost_milli: Number(dup.avg_cost_milli),
    }));

    const sumQtyPerSet = (a, b) => (
      qtyToMilli(Number(a), '每組用量') + qtyToMilli(Number(b), '每組用量')
    ) / 1000;

    /** 零件合併：把組成、銷貨快照、退貨快照中的重複零件改指主檔。 */
    function remapComponentReferences(dupId) {
      // set_components：同 set 已有主檔成分時合併每組用量
      const setRows = db.prepare(
        'select id, set_product_id, qty_per_set from set_components where component_product_id = ?',
      ).all(dupId);
      for (const row of setRows) {
        const existing = db.prepare(
          'select id, qty_per_set from set_components where set_product_id = ? and component_product_id = ?',
        ).get(row.set_product_id, masterId);
        if (existing) {
          db.prepare('update set_components set qty_per_set = ? where id = ?')
            .run(sumQtyPerSet(existing.qty_per_set, row.qty_per_set), existing.id);
          db.prepare('delete from set_components where id = ?').run(row.id);
        } else {
          db.prepare('update set_components set component_product_id = ? where id = ?').run(masterId, row.id);
        }
      }
      // sale_item_components：同明細已有主檔成分時合併用量，成本交由 rebuildInventory 重播
      const saleRows = db.prepare(
        'select id, sale_item_id, qty_per_set from sale_item_components where component_product_id = ?',
      ).all(dupId);
      for (const row of saleRows) {
        const existing = db.prepare(
          'select id, qty_per_set from sale_item_components where sale_item_id = ? and component_product_id = ?',
        ).get(row.sale_item_id, masterId);
        if (existing) {
          db.prepare(
            'update sale_item_components set qty_per_set = ?, unit_cost_milli = 0, cost_twd = 0 where id = ?',
          ).run(sumQtyPerSet(existing.qty_per_set, row.qty_per_set), existing.id);
          db.prepare('delete from sale_item_components where id = ?').run(row.id);
        } else {
          db.prepare('update sale_item_components set component_product_id = ? where id = ?')
            .run(masterId, row.id);
        }
      }
      // return_item_components：同退貨明細已有主檔成分時合併用量並保留原成本總額。
      // unit_cost_milli 為「毫分/個」：成本總額（分）×1000 ÷（退貨組數 × 合併後每組用量總和），
      // 不可只除每組用量（退貨組數 ≠ 1 時會放大單位成本、污染重播平均成本）。
      // 以千分位整數精確計算：unit（毫分）= cost × 10^9 ÷（退貨組數千分位 × 每組用量千分位）。
      const returnRows = db.prepare(`
        select ric.id, ric.return_item_id, ric.qty_per_set, ric.cost_twd, ri.qty as return_qty
          from return_item_components ric
          join return_items ri on ri.id = ric.return_item_id
         where ric.component_product_id = ?
      `).all(dupId);
      for (const row of returnRows) {
        const existing = db.prepare(
          'select id, qty_per_set, cost_twd from return_item_components where return_item_id = ? and component_product_id = ?',
        ).get(row.return_item_id, masterId);
        if (existing) {
          const qty = sumQtyPerSet(existing.qty_per_set, row.qty_per_set);
          const cost = Number(existing.cost_twd) + Number(row.cost_twd);
          const unitCost = mulDivHalfUp(
            cost,
            1000000000,
            qtyToMilli(Number(row.return_qty), '退貨組數') * qtyToMilli(qty, '每組用量'),
          );
          db.prepare(
            'update return_item_components set qty_per_set = ?, unit_cost_milli = ?, cost_twd = ? where id = ?',
          ).run(qty, unitCost, cost, existing.id);
          db.prepare('delete from return_item_components where id = ?').run(row.id);
        } else {
          db.prepare('update return_item_components set component_product_id = ? where id = ?')
            .run(masterId, row.id);
        }
      }
    }

    /**
     * set 合併：組成已於合併前檢核與主檔完全一致，保留主檔組成，
     * 僅移除重複 set 的組成列（不可相加，否則相同組成翻倍）。
     * 零件合併時 set 內同零件相加在 remapComponentReferences，語意不同、保留不變。
     */
    function moveSetComponents(dupId) {
      db.prepare('delete from set_components where set_product_id = ?').run(dupId);
    }

    // M-7：客戶別價格逐 effective_from 比對——同客戶同生效日才保留主檔
    // （重複商品該筆刪除並列入報告 conflicts），不同生效日（含未來預告調價）
    // 一律搬移至主檔；價格歷史改指主檔，合併不遺失未來售價與歷史。
    const customerPriceReport = { moved: [], conflicts: [] };
    function moveCustomerPrices(dupId) {
      const rows = db.prepare(
        `select cp.*, c.name as customer_name from customer_prices cp
          join customers c on c.id = cp.customer_id
          where cp.product_id = ? order by cp.customer_id, cp.effective_from, cp.id`,
      ).all(dupId);
      for (const row of rows) {
        const existing = db.prepare(
          'select id, price_twd from customer_prices where customer_id = ? and product_id = ? and effective_from = ?',
        ).get(row.customer_id, masterId, row.effective_from);
        if (existing) {
          db.prepare('delete from customer_prices where id = ?').run(row.id);
          customerPriceReport.conflicts.push({
            customer_id: row.customer_id,
            customer_name: row.customer_name,
            duplicate_id: dupId,
            effective_from: row.effective_from,
            duplicate_price_twd: Number(row.price_twd),
            master_price_twd: Number(existing.price_twd),
          });
        } else {
          db.prepare('update customer_prices set product_id = ? where id = ?').run(masterId, row.id);
          customerPriceReport.moved.push({
            customer_id: row.customer_id,
            customer_name: row.customer_name,
            duplicate_id: dupId,
            effective_from: row.effective_from,
            price_twd: Number(row.price_twd),
          });
        }
      }
      db.prepare(
        'update customer_price_history set product_id = ?, product_name = ? where product_id = ?',
      ).run(masterId, master.name, dupId);
    }

    for (const dup of merged) {
      if (master.product_type === 'part') remapComponentReferences(dup.id);
      else moveSetComponents(dup.id);
      moveCustomerPrices(dup.id);
      for (const table of ['purchase_items', 'sale_items', 'inventory_adjustments', 'return_items']) {
        db.prepare(`update ${table} set product_id = ? where product_id = ?`).run(masterId, dup.id);
      }
      const note = dup.note
        ? `${dup.note}；已合併至 SKU：${master.sku}`
        : `已合併至 SKU：${master.sku}`;
      db.prepare('update products set is_active = 0, note = ?, updated_at = ? where id = ?')
        .run(note, nowIso(), dup.id);
    }

    rebuildInventory(db, [masterId, ...uniqueDuplicates]);

    const totalAfter = totalQtyMilli(db);
    if (totalAfter !== totalBefore) {
      throw new AppError(
        `合併後全庫總數量不一致（合併前 ${totalBefore}、合併後 ${totalAfter}，單位：千分之一個），合併已取消。`,
        'CONFLICT',
        { total_qty_before: totalBefore, total_qty_after: totalAfter },
      );
    }

    // 全數合併完畢且無殘留重複群組時，補建 norm_key 唯一索引（最後防線）。
    if (findDuplicateGroups(db).length === 0) {
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_norm_key ON products (norm_key) WHERE norm_key IS NOT NULL AND is_active = 1;');
      db.prepare("delete from settings where key = 'duplicate_products_pending'").run();
    }

    const after = getProduct(db, masterId);
    const report = {
      master_id: masterId,
      master_sku: master.sku,
      merged: mergedInfo,
      total_qty_before: totalBefore,
      total_qty_after: totalAfter,
      avg_cost_milli_before: avgCostBefore,
      avg_cost_milli_after: Number(after.avg_cost_milli),
      customer_prices: customerPriceReport,
    };
    writeAudit(db, {
      action: 'merge', table: 'products', recordId: masterId,
      before: { master_id: masterId, merged_ids: uniqueDuplicates },
      after: report,
      note: `商品合併：${mergedInfo.map((m) => `${m.name}（SKU：${m.sku}）`).join('、')} 已合併至 ${master.name}（SKU：${master.sku}）`,
    });
    return report;
  });
}

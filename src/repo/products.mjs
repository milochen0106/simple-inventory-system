// 商品主檔 CRUD（D7：SKU 編號與主檔去重）。
//
// 庫存與移動平均成本存於 products.stock_qty / products.avg_cost_twd，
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
import { normalizeProductKey } from '../../shared/domain.mjs';

// 供 HTTP 層（CSV 匯入）經 repo 物件取用。
export { normalizeProductKey };
import { rebuildInventory } from './inventory.mjs';
import { pagedQuery } from './pagination.mjs';

const PRICE_UNITS = new Set(['pcs', 'set', '100pcs']);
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
  for (const table of ['purchase_items', 'sale_items', 'inventory_adjustments']) {
    const row = db.prepare(`select count(*) as c from ${table} where product_id = ?`).get(productId);
    if (Number(row.c) > 0) return true;
  }
  return false;
}

/**
 * 兩層去重檢查（應用層）。excludeId 供更新時排除自己。
 * 正規化鍵重複 → 409 PRODUCT_DUPLICATE（含既有商品 SKU 與品名）；
 * SKU 重複 → 409 SKU_DUPLICATE；條碼重複 → 409 CONFLICT。
 */
export function assertNoDuplicate(db, { name, spec, material, sku, barcode, excludeId = null } = {}) {
  const normKey = normalizeProductKey(name, spec, material);
  const existing = db.prepare(
    'select id, sku, name from products where norm_key = ? and id != ?',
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

/**
 * 每組內含數量（D3）：NULL/空字串回 null；其餘須為正整數。
 * price_unit='set' 時必填，由呼叫端以 requireUnitsPerSet 檢查。
 */
export function normalizeUnitsPerSet(value) {
  if (value == null || value === '') return null;
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isInteger(n) || n <= 0) {
    throw new AppError(
      '「每組內含數量」必須是大於 0 的整數（個）',
      'BAD_REQUEST',
      { units_per_set: value },
    );
  }
  return n;
}

function assertUnitsPerSetForUnit(priceUnit, unitsPerSet, name) {
  if (priceUnit === 'set' && unitsPerSet == null) {
    throw new AppError(
      `商品「${name}」以「組」計價，必須填寫每組內含數量（個）`,
      'BAD_REQUEST',
      { price_unit: priceUnit, units_per_set: unitsPerSet },
    );
  }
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
    where.push('p.stock_qty < p.safety_stock');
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
  return pagedQuery(db, {
    countSql: `select count(*) as c from products p${whereSql}`,
    sql, params, page, pageSize: page_size,
  });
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

/** 以 SKU 精確查找商品；找不到丟 NOT_FOUND。 */
export function getProductBySku(db, sku) {
  const normalized = normalizeSku(sku);
  if (!normalized) throw new AppError('請提供有效的 SKU。', 'SKU_INVALID', { sku });
  const row = db.prepare(`${productSelect()} where p.sku = ?`).get(normalized);
  if (!row) {
    throw new AppError(`找不到 SKU 為「${normalized}」的商品`, 'NOT_FOUND', { sku: normalized });
  }
  return row;
}

/**
 * 新增商品，回傳新 id。SKU 留空時自動產生（D7-T4）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ name: string, spec?: string|null, material?: string|null,
 *           price_unit?: 'pcs'|'set'|'100pcs', units_per_set?: number|null, safety_stock?: number, note?: string|null,
 *           sku?: string|null, barcode?: string|null }} data
 */
export function createProduct(db, data = {}) {
  const name = requireName(data.name);
  const spec = optionalText(data.spec);
  const material = optionalText(data.material);
  const priceUnit = normalizePriceUnit(data.price_unit);
  const unitsPerSet = normalizeUnitsPerSet(data.units_per_set);
  assertUnitsPerSetForUnit(priceUnit, unitsPerSet, name);
  const safetyStock = normalizeSafetyStock(data.safety_stock);
  const sku = normalizeSku(data.sku);
  const barcode = normalizeBarcode(data.barcode);

  return tx(db, () => {
    const finalSku = sku ?? generateSku(db);
    const normKey = assertNoDuplicate(db, { name, spec, material, sku: finalSku, barcode });
    const result = db.prepare(
      `insert into products (name, spec, material, price_unit, units_per_set, safety_stock, note, is_active, sku, barcode, norm_key)
            values (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(
      name,
      spec,
      material,
      priceUnit,
      unitsPerSet,
      safetyStock,
      optionalText(data.note),
      finalSku,
      barcode,
      normKey,
    );
    const id = Number(result.lastInsertRowid);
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

  const nextName = Object.hasOwn(data, 'name') ? requireName(data.name) : before.name;
  const nextSpec = Object.hasOwn(data, 'spec') ? optionalText(data.spec) : before.spec;
  const nextMaterial = Object.hasOwn(data, 'material') ? optionalText(data.material) : before.material;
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
  // D12：有交易紀錄後 price_unit / units_per_set 不可變更（比照 SKU）。
  const nextPriceUnit = Object.hasOwn(data, 'price_unit')
    ? normalizePriceUnit(data.price_unit) : before.price_unit;
  const nextUnitsPerSet = Object.hasOwn(data, 'units_per_set')
    ? normalizeUnitsPerSet(data.units_per_set) : (before.units_per_set ?? null);
  if (nextPriceUnit !== before.price_unit || nextUnitsPerSet !== (before.units_per_set ?? null)) {
    if (hasTransactionHistory(db, id)) {
      throw new AppError(
        `商品「${before.name}」已有交易紀錄，計價單位與每組內含數量不可變更。`,
        'CONFLICT',
        { id, price_unit: before.price_unit, units_per_set: before.units_per_set ?? null },
      );
    }
    assertUnitsPerSetForUnit(nextPriceUnit, nextUnitsPerSet, nextName);
    if (Object.hasOwn(data, 'price_unit')) {
      sets.push('price_unit = ?');
      params.push(nextPriceUnit);
    }
    if (Object.hasOwn(data, 'units_per_set')) {
      sets.push('units_per_set = ?');
      params.push(nextUnitsPerSet);
    }
  } else if (Object.hasOwn(data, 'price_unit') || Object.hasOwn(data, 'units_per_set')) {
    assertUnitsPerSetForUnit(nextPriceUnit, nextUnitsPerSet, nextName);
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
 * 全部明細（進貨／銷貨／庫存調整）改指主檔，合併商品絕不直接刪除，
 * 備註寫入「已合併至 SKU：X」。合併後重播庫存，全庫總數量必須守恆，
 * 平均成本差異列入合併報告供人工確認，不默默接受。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} masterId 保留的主檔 id
 * @param {number[]} duplicateIds 要合併進主檔的商品 id
 * @returns {{ master_id: number, master_sku: string, merged: Array,
 *   total_qty_before: number, total_qty_after: number,
 *   avg_cost_before: number, avg_cost_after: number }}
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
    for (const dup of merged) {
      if (dup.norm_key !== master.norm_key) {
        throw new AppError(
          `商品「${dup.name}」與主檔「${master.name}」不是同一重複群組，無法合併。`,
          'BAD_REQUEST',
          { master_id: masterId, duplicate_id: dup.id },
        );
      }
    }

    const totalBefore = totalQtyMilli(db);
    const avgCostBefore = Number(master.avg_cost_twd);
    const mergedInfo = merged.map((dup) => ({
      id: dup.id, sku: dup.sku, name: dup.name,
      stock_qty: Number(dup.stock_qty), avg_cost_twd: Number(dup.avg_cost_twd),
    }));

    for (const dup of merged) {
      for (const table of ['purchase_items', 'sale_items', 'inventory_adjustments']) {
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
      avg_cost_before: avgCostBefore,
      avg_cost_after: Number(after.avg_cost_twd),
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

// HTTP 路由處理：把 repo 函式接上 REST 端點，將 AppError 轉成 JSON 錯誤回應。
//
// 回應格式：
//   成功：{ data: ... }
//   錯誤：{ error: "中文訊息", details?: any }  (400 / 404 / 409 / 423 / 500)
//   500 時只回「系統發生錯誤，請重試」，完整錯誤寫 console.error，不洩漏堆疊。

import { AppError } from '../errors.mjs';
import { tx, writeAudit } from '../db.mjs';
import {
  MAX_RESTORE_BYTES, RESTORE_LIMIT_MESSAGE, backupDbWithReport, getBackupSettings,
  pruneBackups, resetDb, resolveBackupDir, restoreDb, runAutoBackup,
} from '../backup.mjs';
import { normalizeTaxRate } from '../repo/tax-rate.mjs';
import { isValidTaxId } from '../repo/tax-id.mjs';
import { normalizeInvoiceNo } from '../repo/invoice.mjs';
import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { decimalPlaces } from '../../shared/domain.mjs';
import { MAX_ATTACHMENT_BYTES } from '../attachment-store.mjs';
import {
  assertAnomaliesConfirmed, assertSaleConfirmed, closePeriod, defaultCloseThrough,
  detectAnomalies, getPeriodClose, isPurchaseNonAmountEdit, isSaleNonAmountEdit,
  reopenPeriod,
} from '../repo/controls.mjs';

/** 將單一 CSV 欄位進行引號處理（包含逗號、換行、引號時需包裹）。 */
function csvField(value) {
  let s = value == null ? '' : String(value);
  // E4：CSV 公式注入防護。字串欄位以 = + - @ |（可含前置空白）開頭時加單引號前綴，
  // Excel 開啟不執行公式；純數字字串（如 -123）不是公式，不加前綴。
  if (typeof value === 'string' && /^\s*[=+\-@|]/.test(s) && !/^\s*[-+]\d+(\.\d+)?\s*$/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** 將記錄陣列轉為 CSV 文字（第一列為標題）。 */
function toCsv(rows, fields) {
  const lines = [fields.map((f) => csvField(f)).join(',')];
  for (const row of rows) {
    lines.push(fields.map((f) => csvField(row[f])).join(','));
  }
  return lines.join('\r\n');
}

/** CSV 解析器：支援引號、逗號及引號欄位中的換行。 */
function parseCsvText(text) {
  const source = String(text).replace(/^\uFEFF/, '');
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"' && field === '') {
      quoted = true;
    } else if (char === ',') {
      record.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      record.push(field);
      if (record.some((value) => value !== '')) records.push(record);
      record = [];
      field = '';
      if (char === '\r' && source[i + 1] === '\n') i++;
    } else {
      field += char;
    }
  }

  if (quoted) throw new AppError('CSV 引號未結束，請檢查檔案格式。', 'BAD_REQUEST');
  record.push(field);
  if (record.some((value) => value !== '')) records.push(record);
  if (records.length === 0) return { headers: [], rows: [] };

  const headers = records[0].map((header) => header.trim());
  const rows = [];
  for (const values of records.slice(1)) {
    const obj = {};
    for (let j = 0; j < headers.length; j++) {
      obj[headers[j]] = values[j] ?? '';
    }
    rows.push(obj);
  }
  return { headers, rows };
}

const CSV_TYPES = new Set(['products', 'suppliers', 'customers', 'purchases', 'sales']);

/**
 * 解析 products CSV 的 components 欄位（set 組成）：`SKU:每組用量;SKU:每組用量`。
 * 回傳 { entries } 或 { error }。
 */
function parseCsvComponents(raw) {
  const text = raw == null ? '' : String(raw).trim();
  if (!text) return { entries: [] };
  const entries = [];
  const seen = new Set();
  for (const segment of text.split(';')) {
    const part = segment.trim();
    if (!part) continue;
    const sep = part.indexOf(':');
    if (sep <= 0 || sep === part.length - 1) {
      return { error: `set 組成「${part}」格式錯誤，應為 SKU:每組用量（多個以分號分隔）` };
    }
    const sku = part.slice(0, sep).trim().toUpperCase();
    const qtyText = part.slice(sep + 1).trim();
    if (!/^[A-Z0-9-]{3,32}$/.test(sku)) {
      return { error: `set 組成 SKU「${sku}」格式不正確` };
    }
    if (!/^(\d+(\.\d+)?|\.\d+)$/.test(qtyText)) {
      return { error: `set 組成「${part}」每組用量不是有效數字` };
    }
    const qty = Number(qtyText);
    if (!Number.isFinite(qty) || qty <= 0) {
      return { error: `set 組成「${part}」每組用量必須大於 0` };
    }
    if (decimalPlaces(qty, '每組用量') > 3) {
      return { error: `set 組成「${part}」每組用量最多只能有 3 位小數` };
    }
    if (seen.has(sku)) {
      return { error: `set 組成零件 SKU「${sku}」重複，請合併用量` };
    }
    seen.add(sku);
    entries.push({ sku, qty_per_set: qty });
  }
  if (entries.length === 0) {
    return { error: 'set 組成格式錯誤，應為 SKU:每組用量（多個以分號分隔）' };
  }
  return { entries };
}

function csvRows(db, r, type, parsed) {
  const out = [];
  if (!CSV_TYPES.has(type)) throw new AppError('不支援的資料類型。', 'BAD_REQUEST');
  const required = type === 'products' ? ['name']
    : type === 'suppliers' || type === 'customers' ? ['name']
      : type === 'purchases' ? ['doc_no', 'date', 'supplier_name', 'import_mode', 'tax_rate', 'product_name', 'qty', 'unit_price_twd']
        : ['doc_no', 'date', 'customer_name', 'tax_rate', 'product_name', 'qty', 'unit_price_twd'];
  const missing = required.filter((header) => !parsed.headers.includes(header));
  if (missing.length) throw new AppError(`CSV 缺少必要欄位：${missing.join(', ')}`, 'BAD_REQUEST');
  // B-11：預覽即標示超限文字欄位（與後端建立上限一致，避免預覽 ready、匯入才 error）。
  const assertCsvText = (value, label, max) => {
    if (value != null && String(value).length > max) {
      throw new Error(`${label}不可超過 ${max} 字元（目前 ${String(value).length} 字元）`);
    }
  };
  if (['products', 'suppliers', 'customers'].includes(type)) {
    // B-10：預載既有鍵集合，逐列 O(1) 查表（原 upper(sku)=?/norm_key=? 逐列全表掃描）。
    const existingSkus = new Set();
    const existingNormKeys = new Set();
    const existingNames = new Set();
    if (type === 'products') {
      for (const p of db.prepare('select sku, norm_key from products').all()) {
        if (p.sku) existingSkus.add(String(p.sku).toUpperCase());
        if (p.norm_key) existingNormKeys.add(p.norm_key);
      }
    } else {
      for (const p of db.prepare(`select name from ${type}`).all()) existingNames.add(p.name);
    }
    const seen = new Set();
    for (const [index, row] of parsed.rows.entries()) {
      try {
        if (!row.name?.trim()) throw new Error('名稱不可空白');
        assertCsvText(row.name.trim(), '名稱', 200);
        assertCsvText(row.note, '備註', 2000);
        if (type === 'products') {
          assertCsvText(row.spec, '規格', 200);
          assertCsvText(row.material, '材質', 200);
        } else {
          assertCsvText(row.contact, '聯絡人', 100);
          assertCsvText(row.phone, '電話', 50);
          assertCsvText(row.mobile, '手機', 50);
          assertCsvText(row.fax, '傳真', 50);
          assertCsvText(row.address, '地址', 500);
        }
        if ((type === 'suppliers' || type === 'customers') && row.tax_id?.trim() && !isValidTaxId(row.tax_id.trim())) {
          throw new Error(`統一編號「${row.tax_id.trim()}」檢核不通過，請確認`);
        }
        if (type === 'products') {
          const safety = Number(row.safety_stock || 0);
          if (!Number.isFinite(safety) || safety < 0) throw new Error('安全庫存必須是大於或等於 0 的數字');
          if (row.price_unit && !['pcs', 'set'].includes(row.price_unit)) throw new Error('計價單位需為 pcs 或 set（100pcs 已移除）');
          if (row.product_type && !['part', 'set'].includes(row.product_type)) throw new Error('商品類型 product_type 需為 part 或 set');
          if (row.product_type && row.price_unit
            && (row.product_type === 'set') !== (row.price_unit === 'set')) {
            throw new Error('商品類型 product_type 與計價單位 price_unit 不一致（part=pcs、set=set）');
          }
          if (row.default_sale_price_twd != null && row.default_sale_price_twd !== '' && !(Number.isInteger(Number(row.default_sale_price_twd)) && Number(row.default_sale_price_twd) >= 0)) throw new Error('預設售價 default_sale_price_twd 須為非負整數分');
          if (row.components && typeof row.components === 'string' && row.components.trim()) {
            const rowType = row.product_type || (row.price_unit === 'set' ? 'set' : 'part');
            if (rowType !== 'set') throw new Error('零件（part）不可設定 set 組成');
          }
        }
        let duplicate;
        if (type === 'products') {
          // D7：CSV 匯入以 SKU 為主鍵；SKU 缺失時才以正規化鍵 (name, spec, material) 判斷。
          const sku = typeof row.sku === 'string' && row.sku.trim() ? row.sku.trim().toUpperCase() : '';
          duplicate = sku
            ? existingSkus.has(sku)
            : existingNormKeys.has(r.normalizeProductKey(row.name.trim(), row.spec ?? '', row.material ?? ''));
        }
        else duplicate = existingNames.has(row.name.trim());
        const key = type === 'products' ? (row.sku?.trim() ? `sku:${row.sku.trim().toUpperCase()}` : `key:${r.normalizeProductKey(row.name.trim(), row.spec ?? '', row.material ?? '')}`) : row.name.trim();
        const repeatedInFile = seen.has(key);
        seen.add(key);
        out.push({ row: index + 2, status: duplicate || repeatedInFile ? 'skip' : 'ready', reason: duplicate || repeatedInFile ? '自然鍵重複，略過' : '', data: row });
      } catch (err) { out.push({ row: index + 2, status: 'error', reason: err.message }); }
    }
    if (type === 'products') {
      // 第二階段：驗證 set 組成（SKU 可指向 DB 既有零件或同檔其他列，包含排在 set 後面的零件列）。
      const typeBySku = new Map();
      for (const p of db.prepare('select sku, product_type from products where sku is not null').all()) {
        typeBySku.set(String(p.sku).toUpperCase(), p.product_type);
      }
      for (const item of out) {
        if (item.status !== 'ready') continue;
        const sku = typeof item.data.sku === 'string' && item.data.sku.trim() ? item.data.sku.trim().toUpperCase() : '';
        const rowType = item.data.product_type || (item.data.price_unit === 'set' ? 'set' : 'part');
        if (sku && !typeBySku.has(sku)) typeBySku.set(sku, rowType);
      }
      for (const item of out) {
        if (item.status !== 'ready') continue;
        const rawComponents = item.data.components;
        const rowType = item.data.product_type || (item.data.price_unit === 'set' ? 'set' : 'part');
        if (rawComponents == null || String(rawComponents).trim() === '') {
          // set 必填 components：空組成 set 不可匯入（與 UI／API 一致）。
          if (rowType === 'set') {
            item.status = 'error';
            item.reason = 'set 套件必須填寫 components 組成（至少一個組成零件，格式 SKU:每組用量）';
          }
          continue;
        }
        try {
          const ownSku = typeof item.data.sku === 'string' && item.data.sku.trim() ? item.data.sku.trim().toUpperCase() : '';
          const parsedComponents = parseCsvComponents(rawComponents);
          if (parsedComponents.error) throw new Error(parsedComponents.error);
          for (const c of parsedComponents.entries) {
            if (ownSku && c.sku === ownSku) {
              throw new Error('set 組成不可包含 set 本身');
            }
            const targetType = typeBySku.get(c.sku);
            if (!targetType) throw new Error(`找不到組成零件 SKU「${c.sku}」`);
            if (targetType !== 'part') {
              throw new Error(`組成零件 SKU「${c.sku}」是 set 套件，組成只能包含零件（part）`);
            }
          }
        } catch (err) {
          item.status = 'error';
          item.reason = err.message;
        }
      }
    }
    return out;
  }
  // 交易單（進貨/銷貨）：B-10 預載來源單號、往來對象、發票號、商品鍵與 set 組成數。
  const table = type;
  const partyTable = type === 'purchases' ? 'suppliers' : 'customers';
  const existingSources = new Set();
  const invoiceColumn = type === 'purchases' ? 'supplier_invoice_no' : 'invoice_no';
  const existingInvoices = new Map();
  for (const doc of db.prepare(`select doc_no, source_doc_no, ${invoiceColumn} as invoice_no from ${table}`).all()) {
    if (doc.doc_no) existingSources.add(doc.doc_no);
    if (doc.source_doc_no) existingSources.add(doc.source_doc_no);
    if (doc.invoice_no && !existingInvoices.has(doc.invoice_no)) {
      existingInvoices.set(doc.invoice_no, doc.doc_no);
    }
  }
  const partiesByName = new Map();
  for (const party of db.prepare(`select id, name, is_active from ${partyTable}`).all()) {
    if (!partiesByName.has(party.name)) partiesByName.set(party.name, []);
    partiesByName.get(party.name).push(party);
  }
  const productsBySku = new Map();
  const productsByNormKey = new Map();
  for (const product of db.prepare('select id, name, sku, norm_key, product_type, is_active from products order by id').all()) {
    if (product.sku) {
      const skuKey = String(product.sku).toUpperCase();
      if (!productsBySku.has(skuKey)) productsBySku.set(skuKey, []);
      productsBySku.get(skuKey).push(product);
    }
    if (product.norm_key) {
      if (!productsByNormKey.has(product.norm_key)) productsByNormKey.set(product.norm_key, []);
      productsByNormKey.get(product.norm_key).push(product);
    }
  }
  const setComponentCounts = new Map();
  for (const row of db.prepare(
    'select set_product_id, count(*) as c from set_components group by set_product_id',
  ).all()) {
    setComponentCounts.set(Number(row.set_product_id), Number(row.c));
  }
  const groups = new Map();
  parsed.rows.forEach((row, index) => {
    const source = String(row.source_doc_no || row.doc_no || '').trim();
    if (!source) { out.push({ row: index + 2, status: 'error', reason: '缺少來源單號' }); return; }
    if (!groups.has(source)) groups.set(source, []);
    groups.get(source).push({ ...row, _row: index + 2 });
  });
  for (const [source, rows] of groups) {
    try {
      if (existingSources.has(source)) { rows.forEach((row) => out.push({ row: row._row, status: 'skip', reason: '來源單號已匯入', source_doc_no: source })); continue; }
      if (rows.some((row) => !row.product_name?.trim() || !(Number(row.qty) > 0))) throw new Error('品項名稱與正數數量為必填');
      // 中-9：同單多列的單頭欄位必須一致，否則整單拒絕（原靜默以首列為準，
      // 其餘列相異的日期/對象/稅率/關稅運費/發票被忽略無警示）。
      const headerFields = type === 'purchases'
        ? ['date', 'supplier_name', 'import_mode', 'tax_rate', 'tax_in_cost',
          'customs_duty_twd', 'freight_twd', 'paid', 'paid_amount_twd',
          'supplier_invoice_no', 'supplier_invoice_date', 'note',
          'source_currency', 'source_amount', 'source_exchange_rate']
        : ['date', 'customer_name', 'tax_rate', 'paid', 'paid_amount_twd',
          'invoice_no', 'invoice_date', 'invoice_status', 'note'];
      for (const field of headerFields) {
        if (!parsed.headers.includes(field)) continue;
        const values = new Set(rows.map((row) => String(row[field] ?? '').trim()));
        if (values.size > 1) {
          throw new Error(
            `同一單據 ${source} 的單頭欄位「${field}」各列不一致（${[...values].join(' / ')}），`
            + '請統一後再匯入',
          );
        }
      }
      // 中-9：單頭金額欄非數字/負數/非整數不得以 Number()||0 靜默少計。
      for (const field of ['customs_duty_twd', 'freight_twd', 'paid_amount_twd']) {
        const raw = rows[0][field];
        if (raw != null && String(raw).trim() !== ''
          && (!/^\d+$/.test(String(raw).trim()))) {
          throw new Error(`單頭欄位「${field}」須為非負整數分（目前「${raw}」）`);
        }
      }
      if (rows[0].tax_rate != null && String(rows[0].tax_rate).trim() !== '') {
        // 稅率白名單與手動建單一致（海外進貨強制 0 除外，仍須為數字）。
        const rate = Number(rows[0].tax_rate);
        if (!Number.isFinite(rate)) throw new Error(`單頭欄位「tax_rate」不是有效數字（目前「${rows[0].tax_rate}」）`);
        if (!(type === 'purchases' && rows[0].import_mode === 'overseas')) {
          normalizeTaxRate(rate, { defaultRate: type === 'sales' ? 0.05 : 0 });
        }
      }
      const partyName = type === 'purchases' ? rows[0].supplier_name : rows[0].customer_name;
      const partyRows = partiesByName.get(partyName) ?? [];
      const party = partyRows[0];
      if (!party) throw new Error(`找不到${type === 'purchases' ? '供應商' : '客戶'}「${partyName}」`);
      if (partyRows.length !== 1) throw new Error('往來對象名稱不唯一，請先清理重複主檔');
      // 中-1：停用主檔不可經 CSV 建立新交易（預覽即標 error）。
      if (Number(party.is_active ?? 1) !== 1) {
        throw new Error(`${type === 'purchases' ? '供應商' : '客戶'}「${partyName}」已停用，不可匯入新交易`);
      }
      const invoiceRaw = type === 'purchases' ? rows[0].supplier_invoice_no : rows[0].invoice_no;
      if (invoiceRaw?.trim()) {
        const invoiceNo = normalizeInvoiceNo(invoiceRaw, type === 'purchases' ? '供應商發票號碼' : '發票號碼');
        const dupDocNo = existingInvoices.get(invoiceNo);
        if (dupDocNo) throw new Error(`發票號碼 ${invoiceNo} 已登錄於單據 ${dupDocNo}，不可重複登錄`);
      }
      if (type === 'sales' && rows[0].invoice_status?.trim()
        && !['not_issued', 'issued', 'void'].includes(rows[0].invoice_status.trim())) {
        throw new Error('發票狀態 invoice_status 須為 not_issued、issued 或 void');
      }
      assertCsvText(rows[0].note, '備註', 2000);
      const anomalyItems = [];
      for (const row of rows) {
        // D7：有 product_sku 欄位時以 SKU 為主鍵；否則以正規化鍵 (name, spec, material) 查找。
        const rowSku = typeof row.product_sku === 'string' && row.product_sku.trim() ? row.product_sku.trim().toUpperCase() : '';
        const productRows = rowSku
          ? (productsBySku.get(rowSku) ?? [])
          : (productsByNormKey.get(r.normalizeProductKey(row.product_name, row.product_spec ?? '', row.product_material ?? '')) ?? []);
        const product = productRows[0];
        if (!product) throw new Error(rowSku ? `找不到 SKU 為「${rowSku}」的商品` : `找不到商品「${row.product_name}」（規格/材質需完全相同）`);
        if (productRows.length !== 1) throw new Error(`商品「${row.product_name}」規格/材質有重複主檔`);
        if (Number(product.is_active ?? 1) !== 1) {
          throw new Error(`商品「${product.name}」已停用，不可匯入新交易`);
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date ?? '')) throw new Error(`第 ${row._row} 列日期格式錯誤`);
        if (type === 'purchases' && row.import_mode && !['overseas', 'local'].includes(row.import_mode)) throw new Error('進貨模式 import_mode 須為 overseas 或 local');
        const unit = row.price_unit || 'pcs';
        if (!['pcs', 'set'].includes(unit)) throw new Error(`第 ${row._row} 列計價單位「${unit}」不正確，僅 pcs 或 set（100pcs 已移除）`);
        const prod = product;
        if (type === 'purchases' && (unit !== 'pcs' || prod?.product_type === 'set')) {
          throw new Error(`商品「${prod?.name ?? row.product_name}」是 set 套件或非 pcs，進貨只能進零件（pcs）`);
        }
        if (type === 'sales') {
          const expected = prod?.product_type === 'set' ? 'set' : 'pcs';
          if (unit !== expected) throw new Error(`商品「${prod?.name ?? row.product_name}」計價單位應為 ${expected}`);
          if (prod?.product_type === 'set' && (setComponentCounts.get(Number(product.id)) ?? 0) === 0) {
            throw new Error(`set「${prod.name}」未定義組成零件，請先於商品主檔維護組成`);
          }
        }
        const num = Number(row.unit_price_twd);
        if (!Number.isInteger(num) || num < 0) throw new Error(`第 ${row._row} 列單價須為非負整數分`);
        assertCsvText(row.item_note, '明細備註', 2000);
        anomalyItems.push({
          product_id: product.id, qty: Number(row.qty),
          price_unit: unit, unit_price_twd: num,
        });
      }
      // B-09：預覽標示異常（補登舊單/未來日期/0 元/低於成本），比照手動建單偵測；
      // confirm 時有異常列須填匯入備註並寫稽核（見 import 路由）。
      const anomalies = detectAnomalies(db, type === 'purchases' ? 'purchase' : 'sale', {
        date: rows[0].date,
        customer_id: type === 'sales' ? party.id : null,
        import_mode: rows[0].import_mode,
        customs_duty_twd: Number(rows[0].customs_duty_twd || 0),
        items: anomalyItems,
      });
      if (type === 'purchases') {
        anomalyItems.forEach((item, index) => {
          if (item.unit_price_twd === 0) {
            anomalies.push({
              code: 'ZERO_AMOUNT_PURCHASE',
              label: '0 元進貨',
              message: `第 ${index + 1} 列商品單價為 0 元`,
              index: index + 1,
              product_id: item.product_id,
            });
          }
        });
      }
      rows.forEach((row) => out.push({
        row: row._row, status: 'ready', reason: '', source_doc_no: source,
        ...(anomalies.length ? { anomalies } : {}),
      }));
    } catch (err) { rows.forEach((row) => out.push({ row: row._row, status: 'error', reason: err.message, source_doc_no: source })); }
  }
  return out.sort((a, b) => a.row - b.row);
}

const STATUS_BY_CODE = {
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  LOCKED: 423,
  PERIOD_LOCKED: 409,
  PRODUCT_DUPLICATE: 409,
  SKU_DUPLICATE: 409,
  SKU_INVALID: 400,
  SKU_REQUIRED: 400,
  SEED_DATA_PRESENT: 409,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  PASSWORD_CHANGE_REQUIRED: 403,
  SETUP_REQUIRED: 409,
  PAYLOAD_TOO_LARGE: 413,
  IDEMPOTENCY_CONFLICT: 409,
  ANOMALY_CONFIRM_REQUIRED: 409,
  CREDIT_CONFIRM_REQUIRED: 409,
  PERIOD_CLOSED: 409,
};

/** 讀取請求 body（JSON），回傳解析後的物件；body 為空時回傳 {}. */
export const MAX_JSON_BODY_BYTES = 1024 * 1024; // D8：1 MiB

export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => new AppError(
      '請求內容不可超過 1 MiB（1,048,576 bytes）。', 'PAYLOAD_TOO_LARGE',
    );
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > MAX_JSON_BODY_BYTES) {
      req.resume?.();
      reject(tooLarge());
      return;
    }
    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_JSON_BODY_BYTES) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      if (!overflow) chunks.push(chunk);
    });
    req.on('end', () => {
      if (overflow) return reject(tooLarge());
      const body = Buffer.concat(chunks).toString('utf8');
      if (!body.trim()) return resolve({});
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        return reject(new AppError('請求內容不是有效的 JSON。', 'BAD_REQUEST'));
      }
      // handler 一律以物件存取 body 欄位；null/陣列/純量回 400 而非 TypeError 500。
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(new AppError('請求內容必須是 JSON 物件。', 'BAD_REQUEST'));
      }
      return resolve(parsed);
    });
    req.on('error', reject);
  });
}

/** 讀取有限大小的文字 body，避免 CSV 匯入無上限佔用記憶體。 */
function readTextBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume?.();
      reject(new AppError('CSV 檔案不可超過 5 MB。', 'BAD_REQUEST'));
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new AppError('CSV 檔案不可超過 5 MB。', 'BAD_REQUEST'));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

/** 讀取有限大小的原始 body（附件上傳）；超過上限回 413 並停止累積。 */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume?.();
      reject(new AppError('附件單檔不可超過 10 MB。', 'PAYLOAD_TOO_LARGE'));
      return;
    }
    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) { overflow = true; chunks.length = 0; return; }
      if (!overflow) chunks.push(chunk);
    });
    req.on('end', () => {
      if (overflow) {
        reject(new AppError('附件單檔不可超過 10 MB。', 'PAYLOAD_TOO_LARGE'));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

/** 回傳 JSON。序列化失敗或回應已送出時不可再拋錯打掛程序（F-1）。 */
export function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  let body;
  try {
    body = JSON.stringify(payload, (key, value) => (
      typeof value === 'bigint' ? value.toString() : value
    ));
  } catch (err) {
    console.error('回應序列化失敗：', err);
    status = 500;
    body = JSON.stringify({ error: '系統發生錯誤，請重試。' });
  }
  try {
    if (!res.headersSent) {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        ...extraHeaders,
      });
    }
    res.end(body);
  } catch (err) {
    console.error('回應送出失敗：', err);
    try { res.destroy?.(); } catch { /* 連線已斷 */ }
  }
}

/** D6：解析 page/page_size 查詢參數（預設 1/50，上限 200，非法回 400）。 */
export function parsePagination(q) {
  const parse = (raw, fallback, label) => {
    if (raw == null || raw === '') return fallback;
    if (!/^\d+$/.test(String(raw))) {
      throw new AppError(`「${label}」必須是正整數。`, 'BAD_REQUEST', { [label]: raw });
    }
    return Number(raw);
  };
  const page = parse(q.page, 1, 'page');
  const pageSize = parse(q.page_size, 50, 'page_size');
  if (page < 1 || page > 1000000) {
    throw new AppError('「page」必須是 1–1000000 的整數。', 'BAD_REQUEST', { page: q.page });
  }
  if (pageSize < 1 || pageSize > 200) {
    throw new AppError('「page_size」必須是 1–200 的整數。', 'BAD_REQUEST', { page_size: q.page_size });
  }
  return { page, page_size: pageSize };
}

/** 中-10：僅在帶 page/page_size 時啟用分頁，未帶維持既有陣列回應相容。 */
function optionalPagination(q) {
  return (q.page != null && q.page !== '') || (q.page_size != null && q.page_size !== '')
    ? parsePagination(q) : {};
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * D8：冪等建立。帶 Idempotency-Key 時，同鍵同內容回原回應（replay），
 * 同鍵不同內容 409；冪等紀錄與建立在同一交易內寫入。
 * createFn 回傳要放在 { data } 的結果；opts.status 為建立成功狀態碼（預設 200）。
 * hash 只算客戶端原始 body：伺服器寫回的 anomalies/credit_warnings 一律排除，
 * 且呼叫端應把異常/信用確認放進 createFn 內，先查 replay 再確認（B-04）。
 */
export function idempotentCreate(db, req, endpoint, body, createFn, { status = 200 } = {}) {
  const rawKey = req.headers?.['idempotency-key'];
  if (rawKey == null || rawKey === '') return { status, payload: { data: createFn() }, replay: false };
  const key = String(rawKey).trim();
  if (!key || key.length > 128) {
    throw new AppError('「Idempotency-Key」長度須為 1–128 字元。', 'BAD_REQUEST');
  }
  const userId = req.user?.id ?? 0;
  const { anomalies: _a, credit_warnings: _c, ...clientBody } = body ?? {};
  const hash = createHash('sha256').update(stableStringify(clientBody)).digest('hex');
  return tx(db, () => {
    const existing = db.prepare(
      'select * from idempotency_keys where key = ? and endpoint = ? and user_id = ?',
    ).get(key, endpoint, userId);
    if (existing) {
      if (existing.request_hash !== hash) {
        throw new AppError(
          '同一冪等鍵已用於不同內容的請求，請重新整理後再送出。', 'IDEMPOTENCY_CONFLICT',
        );
      }
      return {
        status: Number(existing.response_status),
        payload: JSON.parse(existing.response_json),
        replay: true,
      };
    }
    const payload = { data: createFn() };
    db.prepare(
      `insert into idempotency_keys (key, endpoint, user_id, request_hash, response_status, response_json)
       values (?, ?, ?, ?, ?, ?)`,
    ).run(key, endpoint, userId, hash, status, JSON.stringify(payload));
    return { status, payload, replay: false };
  });
}

/** 回傳錯誤 JSON（已知 AppError → 對應 status；未知錯誤一律 500 通用訊息，不洩漏細節）。 */
export function sendError(res, err) {
  // 中-6：唯一/外鍵/檢查約束屬客戶端資料衝突，回 409/400 而非 500
  // （訊息不洩漏表結構細節，完整錯誤寫 console 供追蹤）。
  if (!(err instanceof AppError) && typeof err?.message === 'string'
    && /UNIQUE constraint failed|FOREIGN KEY constraint failed/.test(err.message)) {
    console.error('資料約束衝突：', err);
    sendJson(res, 409, { error: '資料與既有紀錄衝突（重複或已被引用），請重新整理後確認再送出。' });
    return;
  }
  if (!(err instanceof AppError) && typeof err?.message === 'string'
    && /CHECK constraint failed|NOT NULL constraint failed|datatype mismatch/.test(err.message)) {
    console.error('資料格式約束錯誤：', err);
    sendJson(res, 400, { error: '輸入資料格式不正確，請確認後再送出。' });
    return;
  }
  if (err instanceof AppError && STATUS_BY_CODE[err.code] != null) {
    const payload = { error: err.message };
    if (err.details != null) payload.details = err.details;
    sendJson(res, STATUS_BY_CODE[err.code], payload);
    return;
  }
  console.error('未預期錯誤：', err);
  sendJson(res, 500, { error: '系統發生錯誤，請重試。' });
}

/** 將查詢字串解析成物件。畸形跳脫回 400；值可含 =；+ 視為空白。 */
export function parseQuery(queryString) {
  const params = {};
  if (!queryString) return params;
  const decode = (value) => {
    try {
      return decodeURIComponent(String(value).replace(/\+/g, ' '));
    } catch {
      throw new AppError('查詢參數格式不正確。', 'BAD_REQUEST');
    }
  };
  for (const pair of queryString.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const k = eq === -1 ? pair : pair.slice(0, eq);
    const v = eq === -1 ? '' : pair.slice(eq + 1);
    params[decode(k)] = decode(v);
  }
  return params;
}

/** D1：唯讀角色遮蔽的成本欄位（平均成本、進貨價、毛利相關）。 */
const COST_FIELDS = new Set([
  'avg_cost_milli', 'unit_price_twd', 'amount_twd', 'landed_unit_cost_milli',
  'customs_duty_twd', 'freight_twd', 'total_cost_twd',
  'cost_twd', 'recent_purchase_price', 'profit_cents',
  'unit_cost_milli', 'component_avg_cost_milli', 'cost_milli',
  'avg_cost_milli_before', 'avg_cost_milli_after',
  // F3 存貨評價（reader 遮蔽成本與存貨金額）。
  'value_twd', 'set_cost_milli', 'total_value_twd',
]);

/**
 * D1：遞迴將資料中的成本欄位設為 null（保留鍵名，前端以「—」顯示）。
 * 只對唯讀角色呼叫；管理者與操作者看到完整資料。
 */
function maskCosts(data) {
  if (Array.isArray(data)) return data.map(maskCosts);
  if (data && typeof data === 'object') {
    const out = { ...data };
    for (const key of Object.keys(out)) {
      if (COST_FIELDS.has(key)) out[key] = null;
      else if (out[key] && typeof out[key] === 'object') out[key] = maskCosts(out[key]);
    }
    return out;
  }
  return data;
}

/** D1：唯讀角色回傳遮蔽後資料，其他角色原樣回傳。 */
function maskForReader(req, data) {
  return req.user?.role === 'reader' ? maskCosts(data) : data;
}

/** M3：reader 遮蔽信用額度欄位（額度／使用率／超額），逾期金額比照客戶帳齡可見。 */
function maskCreditForReader(req, data) {
  if (req.user?.role !== 'reader') return data;
  const maskOne = (row) => (row && typeof row === 'object' ? {
    ...row, credit_limit_twd: null, credit_usage_ratio: null, credit_over_twd: null,
  } : row);
  return Array.isArray(data) ? data.map(maskOne) : maskOne(data);
}

/** F4：reader 遮蔽客戶別價格與價格歷史金額（比照成本遮蔽原則）。 */
function maskCustomerPricesForReader(req, data) {
  if (req.user?.role !== 'reader') return data;
  const maskOne = (row) => (row && typeof row === 'object' ? {
    ...row,
    ...('price_twd' in row ? { price_twd: null } : {}),
    ...('old_price_twd' in row ? { old_price_twd: null } : {}),
    ...('new_price_twd' in row ? { new_price_twd: null } : {}),
  } : row);
  return Array.isArray(data) ? data.map(maskOne) : maskOne(data);
}

/** 進貨單頭金額欄（與銷貨同名，僅進貨遮蔽）：唯讀角色設 null。原幣金額/匯率可反推總額，一併遮蔽。 */
const PURCHASE_AMOUNT_FIELDS = [
  'subtotal_twd', 'tax_twd', 'total_twd', 'paid_amount_twd', 'total_cost_twd',
  'source_amount', 'source_exchange_rate',
];
function maskPurchaseForReader(req, data) {
  if (req.user?.role !== 'reader') return data;
  const masked = maskCosts(data);
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = { ...node };
      for (const key of PURCHASE_AMOUNT_FIELDS) if (key in out) out[key] = null;
      for (const key of Object.keys(out)) {
        if (out[key] && typeof out[key] === 'object') out[key] = walk(out[key]);
      }
      return out;
    }
    return node;
  };
  return walk(masked);
}

/** D9：唯讀角色遮蔽進貨退貨金額（銷貨退貨可見，比照進貨遮蔽原則）。 */
function maskReturnsForReader(req, data) {
  if (req.user?.role !== 'reader') return data;
  const maskOne = (node) => {
    if (Array.isArray(node)) return node.map(maskOne);
    if (node && typeof node === 'object') {
      if (node.type === 'purchase_return') {
        const masked = maskPurchaseForReader(req, node);
        return { ...masked, pending_amount_twd: null, offset_amount_twd: null };
      }
      if (node.header && node.header.type === 'purchase_return') {
        return {
          header: {
            ...maskPurchaseForReader(req, node.header),
            pending_amount_twd: null, offset_amount_twd: null,
          },
          // 原單價/價差同為進價資訊，一併遮蔽。
          items: maskCosts(node.items).map((item) => ({
            ...item, original_unit_price_twd: null, price_diff_twd: null,
          })),
        };
      }
      return node;
    }
    return node;
  };
  // v1.18.4：退貨詳情 header.party_tax_id 為往來對象統編別名欄位，
  // 比照主檔 tax_id 遮蔽；深層掃描確保 GET/PUT/列表任何形狀都不外洩。
  const stripPartyTaxId = (node) => {
    if (Array.isArray(node)) return node.map(stripPartyTaxId);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [key, value] of Object.entries(node)) {
        out[key] = key === 'party_tax_id' ? null : stripPartyTaxId(value);
      }
      return out;
    }
    return node;
  };
  return stripPartyTaxId(maskCosts(maskOne(data)));
}

/** reader 主檔個資遮蔽：聯絡人/電話/手機/傳真/地址/統編/email 設 null（名稱與營運數字保留）。 */
const PARTY_PII_FIELDS = ['contact', 'phone', 'mobile', 'fax', 'address', 'tax_id', 'party_tax_id', 'email'];
function maskPartyPiiForReader(req, data) {
  if (req.user?.role !== 'reader') return data;
  const maskOne = (row) => {
    if (!row || typeof row !== 'object') return row;
    const out = { ...row };
    for (const field of PARTY_PII_FIELDS) if (field in out) out[field] = null;
    return out;
  };
  return Array.isArray(data) ? data.map(maskOne) : maskOne(data);
}

/** B-01/M-2：reader 遮蔽供應商金額統計（累計應付/本月進貨/逾期），筆數保留。 */
const SUPPLIER_AMOUNT_FIELDS = [
  'total_cents', 'unpaid_cents', 'this_month_total',
  'last_month_unreceived', 'this_month_received', 'overdue_cents',
  'notes_cents', 'notes_overdue_cents', 'exposure_cents',
];
function maskSupplierForReader(req, data) {
  if (req.user?.role !== 'reader') return data;
  const maskOne = (row) => {
    if (!row || typeof row !== 'object') return row;
    const out = { ...row };
    for (const field of SUPPLIER_AMOUNT_FIELDS) if (field in out) out[field] = null;
    return out;
  };
  return Array.isArray(data) ? data.map(maskOne) : maskOne(data);
}

/**
 * B-01/M-2：reader 遮蔽供應商對帳單（preview/詳情）全部金額：
 * 逐列進價、退貨、逐筆流水、totals 與 header.party 統計。
 * 客戶對帳單為銷貨金額，reader 本可見，原樣回傳。
 */
function maskStatementForReader(req, data, knownType = null) {
  if (req.user?.role !== 'reader' || !data || typeof data !== 'object') return data;
  // preview 的 header 無 type，由呼叫端傳入查詢的 type。
  const type = knownType ?? data.header?.type ?? data.type;
  if (type !== 'supplier') {
    // 客戶對帳單金額 reader 本可見，但 party 個資比照主檔遮蔽。
    return {
      ...data,
      header: { ...data.header, party: maskPartyPiiForReader(req, data.header?.party) },
    };
  }
  const nullFields = (row, fields) => {
    if (!row || typeof row !== 'object') return row;
    const out = { ...row };
    for (const field of fields) if (field in out) out[field] = null;
    return out;
  };
  return {
    ...data,
    header: {
      ...data.header,
      party: maskPartyPiiForReader(req, maskSupplierForReader(req, data.header?.party)),
    },
    rows: (data.rows ?? []).map((row) => nullFields(row, ['unit_price', 'net', 'tax', 'gross', 'twd'])),
    returns: (data.returns ?? []).map((row) => nullFields(
      row, ['subtotal_twd', 'tax_twd', 'total_twd', 'pending_amount_twd'],
    )),
    entries: (data.entries ?? []).map((row) => nullFields(
      row, ['net', 'tax', 'amount', 'balance', 'pending_amount_twd'],
    )),
    totals: nullFields(data.totals, [
      'net', 'tax', 'gross', 'paid', 'balance', 'twd', 'returns_gross',
      'docs_net', 'docs_tax', 'docs_gross', 'returns_net', 'returns_tax',
      'pending_returns', 'opening_balance', 'closing_balance',
      'payments_total', 'refunds_total',
    ]),
  };
}

/** 建立 routes：routerouter.add(...) 的全部呼叫集中在此。repo 物件必須包含所有 repo 函式。 */
export function createRoutes({ router, repo, db }) {
  const r = repo;

  // E6：單據日期落在草稿對帳單期間時，於回應附 warnings 提示未定版。
  const withDraftWarnings = (data, type, partyId, date) => {
    const warnings = r.draftStatementWarnings(db, type, partyId, date);
    return warnings.length ? { ...data, warnings } : data;
  };

  // L1：異常攔截（409 附清單，帶 anomaly_note 重送放行）。
  // 偵測結果寫回 payload.anomalies，repo 建立/編輯時與單據同交易寫入稽核。
  const confirmAnomalies = (kind, payload) => {
    payload.anomalies = assertAnomaliesConfirmed(db, kind, payload);
    return payload;
  };

  // L1+M3：銷貨異常＋信用/逾期合併確認（409 附兩份清單，備註必填不硬擋）。
  const confirmSale = (payload, opts = {}) => {
    const { anomalies, credit_warnings: creditWarnings } = assertSaleConfirmed(db, payload, opts);
    payload.anomalies = anomalies;
    payload.credit_warnings = creditWarnings;
    return payload;
  };

  const sendCsv = (res, filename, csv) => {
    const bom = '\uFEFF';
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
      'Content-Length': Buffer.byteLength(bom + csv),
    });
    res.end(bom + csv);
  };

  // ---------- 商品 ----------
  router.add('GET', '/api/products', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const result = r.listProducts(db, {
      q: q.q ?? '',
      material: q.material ?? '',
      product_type: q.product_type ?? '',
      low: q.low === 'true',
      includeInactive: q.includeInactive === 'true',
      sort: q.sort ?? '',
      dir: q.dir ?? '',
      ...parsePagination(q),
    });
    sendJson(res, 200, {
      data: maskForReader(req, result.rows),
      meta: { total: result.total, page: result.page, page_size: result.page_size, total_pages: result.total_pages },
    });
  });

  router.add('POST', '/api/products', async (req, res) => {
    const body = await readJsonBody(req);
    const id = r.createProduct(db, {
      name: body.name,
      spec: body.spec,
      material: body.material,
      product_type: body.product_type,
      price_unit: body.price_unit,
      default_sale_price_twd: body.default_sale_price_twd,
      components: body.components,
      safety_stock: body.safety_stock,
      note: body.note,
      sku: body.sku,
      barcode: body.barcode,
    });
    sendJson(res, 200, { data: { id } });
  });

  // D7：重複主檔清單（合併前人工確認）與合併端點。須註冊在 :id 路由之前。
  router.add('GET', '/api/products/duplicates', async (req, res, params) => {
    sendJson(res, 200, { data: maskForReader(req, r.findDuplicateGroups(db)) });
  });

  router.add('POST', '/api/products/merge', async (req, res) => {
    const body = await readJsonBody(req);
    const report = r.mergeProducts(db, Number(body.master_id), body.duplicate_ids);
    sendJson(res, 200, { data: report });
  }, { roles: ['admin'] });

  router.add('GET', '/api/products/:id', async (req, res, params) => {
    const product = r.getProduct(db, Number(params.id));
    sendJson(res, 200, { data: maskForReader(req, product) });
  });

  router.add('PUT', '/api/products/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    r.updateProduct(db, Number(params.id), body);
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('DELETE', '/api/products/:id', async (req, res, params) => {
    r.deleteProduct(db, Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: ['admin'] }); // B-06：主檔刪除限 admin

  router.add('GET', '/api/products/:id/history', async (req, res, params) => {
    const history = r.productHistory(db, Number(params.id));
    sendJson(res, 200, { data: maskForReader(req, history) });
  });

  // ---------- 庫存調整 ----------
  router.add('GET', '/api/inventory-adjustments', async (req, res) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    sendJson(res, 200, {
      data: maskForReader(req, r.listInventoryAdjustments(db, { ...q, ...optionalPagination(q) })),
    });
  });

  router.add('POST', '/api/inventory-adjustments', async (req, res) => {
    const body = await readJsonBody(req);
    const outcome = idempotentCreate(db, req, 'POST /api/inventory-adjustments', body, () => {
      confirmAnomalies('adjustment', body);
      return r.createInventoryAdjustment(db, body);
    }, { status: 201 });
    sendJson(res, outcome.status, outcome.payload,
      outcome.replay ? { 'Idempotent-Replay': 'true' } : {});
  });

  router.add('GET', '/api/inventory-adjustments/:id', async (req, res, params) => {
    sendJson(res, 200, { data: maskForReader(req, r.getInventoryAdjustment(db, Number(params.id))) });
  });

  router.add('PUT', '/api/inventory-adjustments/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    const current = r.getInventoryAdjustment(db, Number(params.id));
    body.anomalies = assertAnomaliesConfirmed(db, 'adjustment', { date: body.date ?? current.date, anomaly_note: body.anomaly_note });
    sendJson(res, 200, { data: r.updateInventoryAdjustment(db, Number(params.id), body) });
  }, { roles: ['admin'] }); // B-06：調整編輯（改寫庫存歷史）限 admin

  router.add('DELETE', '/api/inventory-adjustments/:id', async (req, res, params) => {
    r.deleteInventoryAdjustment(db, Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: ['admin'] }); // B-06：調整刪除限 admin

  // ---------- 供應商 ----------
  router.add('GET', '/api/suppliers', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const suppliers = r.listParties(db, 'supplier', {
      q: q.q ?? '',
      includeInactive: q.includeInactive === 'true',
      payment_type: q.payment_type ?? '',
      status: q.status ?? '',
      sort: q.sort ?? '',
      dir: q.dir ?? '',
      excludePiiSearch: req.user?.role === 'reader',
    });
    sendJson(res, 200, { data: maskPartyPiiForReader(req, maskSupplierForReader(req, suppliers)) });
  });

  router.add('POST', '/api/suppliers', async (req, res) => {
    const body = await readJsonBody(req);
    const id = r.createParty(db, 'supplier', {
      name: body.name,
      contact: body.contact,
      phone: body.phone,
      mobile: body.mobile,
      fax: body.fax,
      address: body.address,
      tax_id: body.tax_id,
      payment_type: body.payment_type,
      payment_term_type: body.payment_term_type,
      payment_cutoff_day: body.payment_cutoff_day,
      payment_due_rule: body.payment_due_rule,
      payment_due_day: body.payment_due_day,
      payment_custom_days: body.payment_custom_days,
      note: body.note,
    });
    const duplicates = r.findPartyDuplicates(db, 'supplier', { name: body.name, tax_id: body.tax_id, excludeId: id });
    sendJson(res, 200, { data: duplicates.length ? { id, duplicate_warnings: duplicates } : { id } });
  });

  router.add('GET', '/api/suppliers/:id', async (req, res, params) => {
    const party = r.getParty(db, 'supplier', Number(params.id));
    sendJson(res, 200, { data: maskPartyPiiForReader(req, maskSupplierForReader(req, party)) });
  });

  router.add('PUT', '/api/suppliers/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    r.updateParty(db, 'supplier', Number(params.id), body);
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('DELETE', '/api/suppliers/:id', async (req, res, params) => {
    r.deleteParty(db, 'supplier', Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: ['admin'] }); // B-06：主檔刪除限 admin

  // ---------- 客戶 ----------
  router.add('GET', '/api/customers', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const customers = r.listParties(db, 'customer', {
      q: q.q ?? '',
      includeInactive: q.includeInactive === 'true',
      payment_type: q.payment_type ?? '',
      status: q.status ?? '',
      sort: q.sort ?? '',
      dir: q.dir ?? '',
      excludePiiSearch: req.user?.role === 'reader',
    });
    sendJson(res, 200, { data: maskPartyPiiForReader(req, maskCreditForReader(req, customers)) });
  });

  router.add('POST', '/api/customers', async (req, res) => {
    const body = await readJsonBody(req);
    const id = r.createParty(db, 'customer', {
      name: body.name,
      contact: body.contact,
      phone: body.phone,
      mobile: body.mobile,
      fax: body.fax,
      address: body.address,
      tax_id: body.tax_id,
      payment_term_type: body.payment_term_type,
      payment_cutoff_day: body.payment_cutoff_day,
      payment_due_rule: body.payment_due_rule,
      payment_due_day: body.payment_due_day,
      payment_custom_days: body.payment_custom_days,
      credit_limit_twd: body.credit_limit_twd,
      note: body.note,
    });
    const duplicates = r.findPartyDuplicates(db, 'customer', { name: body.name, tax_id: body.tax_id, excludeId: id });
    sendJson(res, 200, { data: duplicates.length ? { id, duplicate_warnings: duplicates } : { id } });
  });

  router.add('GET', '/api/customers/:id', async (req, res, params) => {
    const party = r.getParty(db, 'customer', Number(params.id));
    sendJson(res, 200, { data: maskPartyPiiForReader(req, maskCreditForReader(req, party)) });
  });

  router.add('PUT', '/api/customers/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    r.updateParty(db, 'customer', Number(params.id), body);
    sendJson(res, 200, { data: { ok: true } });
  });

  router.add('DELETE', '/api/customers/:id', async (req, res, params) => {
    r.deleteParty(db, 'customer', Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: ['admin'] }); // B-06：主檔刪除限 admin

  // ---------- 客戶別價格（Sprint 7 SET-9） ----------
  router.add('GET', '/api/customer-prices', async (req, res) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    sendJson(res, 200, {
      data: maskCustomerPricesForReader(req, r.listCustomerPrices(db, {
        customer_id: q.customer_id ? Number(q.customer_id) : null,
        product_id: q.product_id ? Number(q.product_id) : null,
        ...optionalPagination(q),
      })),
    });
  });

  router.add('GET', '/api/customer-prices/resolve', async (req, res) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    if (!q.customer_id || !q.product_id) {
      throw new AppError('請提供 customer_id 與 product_id。', 'BAD_REQUEST');
    }
    sendJson(res, 200, {
      data: maskCustomerPricesForReader(
        req, r.resolveCustomerPrice(db, Number(q.customer_id), Number(q.product_id), q.date || null),
      ),
    });
  });

  router.add('GET', '/api/customer-prices/history', async (req, res) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    sendJson(res, 200, {
      data: maskCustomerPricesForReader(req, r.listCustomerPriceHistory(db, {
        customer_id: q.customer_id ? Number(q.customer_id) : null,
        product_id: q.product_id ? Number(q.product_id) : null,
      })),
    });
  });

  router.add('POST', '/api/customer-prices', async (req, res) => {
    const body = await readJsonBody(req);
    sendJson(res, 200, { data: r.upsertCustomerPrice(db, body) });
  });

  router.add('DELETE', '/api/customer-prices/:id', async (req, res, params) => {
    sendJson(res, 200, { data: r.deleteCustomerPrice(db, Number(params.id)) });
  }, { roles: ['admin'] }); // B-06：客價刪除限 admin

  // ---------- 遷移刪除清單（Sprint 7 SET-11，供核對） ----------
  router.add('GET', '/api/migrations/v11/deletions', async (req, res) => {
    const row = db.prepare(
      "select value from settings where key = 'migration_v11_deletion_list'",
    ).get();
    if (!row) {
      sendJson(res, 200, { data: null });
      return;
    }
    let data = null;
    try { data = JSON.parse(row.value); } catch { data = null; }
    sendJson(res, 200, { data });
  }, { roles: ['admin', 'operator'] });

  // ---------- 進貨 ----------
  router.add('GET', '/api/purchases', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const result = r.listPurchases(db, {
      from: q.from ?? '',
      to: q.to ?? '',
      date: q.date ?? '',
      on: q.on ?? '',
      supplier_id: q.supplier_id ? Number(q.supplier_id) : null,
      q: q.q ?? '',
      paid: q.paid,
      status: q.status,
      sort: q.sort ?? '',
      dir: q.dir ?? '',
      ...parsePagination(q),
    });
    sendJson(res, 200, {
      data: maskPurchaseForReader(req, result.rows),
      meta: { total: result.total, page: result.page, page_size: result.page_size, total_pages: result.total_pages },
    });
  });

  router.add('POST', '/api/purchases', async (req, res) => {
    const body = await readJsonBody(req);
    const outcome = idempotentCreate(db, req, 'POST /api/purchases', body, () => {
      confirmAnomalies('purchase', body);
      return r.createPurchase(db, {
      supplier_id: body.supplier_id,
      date: body.date,
      import_mode: body.import_mode,
      source_currency: body.source_currency,
      source_amount: body.source_amount,
      source_exchange_rate: body.source_exchange_rate,
      tax_rate: body.tax_rate,
      tax_in_cost: body.tax_in_cost,
      customs_duty_twd: body.customs_duty_twd,
      freight_twd: body.freight_twd,
      paid: body.paid,
      paid_at: body.paid_at,
      supplier_invoice_no: body.supplier_invoice_no,
      supplier_invoice_date: body.supplier_invoice_date,
      note: body.note,
      items: body.items,
      due_date: body.due_date,
      payment_method: body.payment_method ?? body.method,
      check_no: body.check_no,
      check_due_date: body.check_due_date,
        anomaly_note: body.anomaly_note,
        anomalies: body.anomalies,
      });
    });
    if (!outcome.replay) {
      outcome.payload = { data: withDraftWarnings(outcome.payload.data, 'supplier', body.supplier_id, body.date) };
    }
    sendJson(res, outcome.status, outcome.payload,
      outcome.replay ? { 'Idempotent-Replay': 'true' } : {});
  });

  router.add('GET', '/api/purchases/:id', async (req, res, params) => {
    const purchase = r.getPurchase(db, Number(params.id));
    sendJson(res, 200, { data: maskPurchaseForReader(req, purchase) });
  });

  router.add('PUT', '/api/purchases/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    const currentPurchase = r.getPurchase(db, Number(params.id));
    body.anomalies = isPurchaseNonAmountEdit(currentPurchase, body)
      ? []
      : assertAnomaliesConfirmed(db, 'purchase', {
        date: body.date ?? currentPurchase.header.date,
        import_mode: body.import_mode ?? currentPurchase.header.import_mode,
        customs_duty_twd: body.customs_duty_twd ?? currentPurchase.header.customs_duty_twd,
        items: body.items ?? currentPurchase.items,
        paid: body.paid,
        payment_method: body.payment_method ?? body.method,
        anomaly_note: body.anomaly_note,
      });
    r.updatePurchase(db, Number(params.id), body);
    const header = r.getPurchase(db, Number(params.id)).header;
    sendJson(res, 200, { data: withDraftWarnings({ ok: true }, 'supplier', header.supplier_id, header.date) });
  });

  router.add('DELETE', '/api/purchases/:id', async (req, res, params) => {
    sendJson(res, 200, { data: r.deletePurchase(db, Number(params.id)) });
  }, { roles: ['admin'] });

  router.add('GET', '/api/purchases/:id/payments', async (req, res, params) => {
    sendJson(res, 200, { data: maskPurchaseForReader(req, r.listPayments(db, 'purchase', Number(params.id))) });
  });
  router.add('POST', '/api/purchases/:id/payments', async (req, res, params) => {
    const body = await readJsonBody(req);
    const doc = r.getPurchase(db, Number(params.id)).header;
    const outcome = idempotentCreate(
      db, req, `POST /api/purchases/${params.id}/payments`, body, () => {
        body.anomalies = assertAnomaliesConfirmed(db, 'payment', {
          paid_date: body.paid_date ?? doc.date, method: body.method, anomaly_note: body.anomaly_note,
        });
        return r.addPayment(db, 'purchase', Number(params.id), body);
      }, { status: 201 },
    );
    sendJson(res, outcome.status, outcome.payload,
      outcome.replay ? { 'Idempotent-Replay': 'true' } : {});
  });
  router.add('GET', '/api/sales/:id/payments', async (req, res, params) => {
    sendJson(res, 200, { data: r.listPayments(db, 'sale', Number(params.id)) });
  });
  router.add('POST', '/api/sales/:id/payments', async (req, res, params) => {
    const body = await readJsonBody(req);
    const doc = r.getSale(db, Number(params.id)).header;
    const outcome = idempotentCreate(
      db, req, `POST /api/sales/${params.id}/payments`, body, () => {
        body.anomalies = assertAnomaliesConfirmed(db, 'payment', {
          paid_date: body.paid_date ?? doc.date, method: body.method, anomaly_note: body.anomaly_note,
        });
        return r.addPayment(db, 'sale', Number(params.id), body);
      }, { status: 201 },
    );
    sendJson(res, outcome.status, outcome.payload,
      outcome.replay ? { 'Idempotent-Replay': 'true' } : {});
  });
  router.add('DELETE', '/api/payments/:id', async (req, res, params) => {
    sendJson(res, 200, { data: r.deletePayment(db, Number(params.id)) });
  }, { roles: ['admin'] });
  router.add('POST', '/api/payments/:id/check-cleared', async (req, res, params) => {
    const body = await readJsonBody(req);
    sendJson(res, 200, { data: r.setCheckCleared(db, Number(params.id), body.cleared) });
  });
  // N-1：跳票/退票標記與取消限管理者（回沖應收、留痕）。
  router.add('POST', '/api/payments/:id/check-bounced', async (req, res, params) => {
    const body = await readJsonBody(req);
    sendJson(res, 200, {
      data: r.setCheckBounced(db, Number(params.id), {
        bounced: body.bounced, note: body.note ?? null, date: body.date ?? null,
      }),
    });
  }, { roles: ['admin'] });
  router.add('GET', '/api/aging', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const result = r.aging(db, q.type ?? 'customer', q.today, { basis: q.basis ?? 'due' });
    if (req.user?.role === 'reader' && result.type === 'supplier') {
      const mask = (o) => ({
        ...o, d0_30: null, d31_60: null, d61_90: null, d91_plus: null,
        not_due: null, overdue_1_30: null, overdue_31_60: null,
        overdue_61_90: null, overdue_90_plus: null,
        total: null, pending_returns: null,
        notes_twd: null, notes_overdue_twd: null, exposure_twd: null,
      });
      sendJson(res, 200, {
        data: {
          ...result,
          parties: result.parties.map(mask),
          totals: mask(result.totals),
          pending_returns: (result.pending_returns ?? []).map((row) => ({ ...row, amount: null })),
        },
      });
      return;
    }
    sendJson(res, 200, { data: result });
  });

  // ---------- 銷貨 ----------
  router.add('GET', '/api/sales', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const result = r.listSales(db, {
      from: q.from ?? '',
      to: q.to ?? '',
      date: q.date ?? '',
      on: q.on ?? '',
      customer_id: q.customer_id ? Number(q.customer_id) : null,
      q: q.q ?? '',
      paid: q.paid,
      status: q.status,
      invoice_status: q.invoice_status ?? '',
      sort: q.sort ?? '',
      dir: q.dir ?? '',
      ...parsePagination(q),
    });
    sendJson(res, 200, {
      data: maskForReader(req, result.rows),
      meta: { total: result.total, page: result.page, page_size: result.page_size, total_pages: result.total_pages },
    });
  });

  router.add('POST', '/api/sales', async (req, res) => {
    const body = await readJsonBody(req);
    const outcome = idempotentCreate(db, req, 'POST /api/sales', body, () => {
      confirmSale(body);
      return r.createSale(db, {
      customer_id: body.customer_id,
      date: body.date,
      tax_rate: body.tax_rate,
      paid: body.paid,
      invoice_no: body.invoice_no,
      invoice_date: body.invoice_date,
      invoice_status: body.invoice_status,
      note: body.note,
      items: body.items,
      due_date: body.due_date,
      payment_method: body.payment_method ?? body.method,
      check_no: body.check_no,
      check_due_date: body.check_due_date,
      anomaly_note: body.anomaly_note,
      credit_note: body.credit_note,
        anomalies: body.anomalies,
        credit_warnings: body.credit_warnings,
      });
    });
    if (!outcome.replay) {
      outcome.payload = { data: withDraftWarnings(outcome.payload.data, 'customer', body.customer_id, body.date) };
    }
    sendJson(res, outcome.status, outcome.payload,
      outcome.replay ? { 'Idempotent-Replay': 'true' } : {});
  });

  router.add('GET', '/api/sales/:id', async (req, res, params) => {
    const sale = r.getSale(db, Number(params.id));
    sendJson(res, 200, { data: maskForReader(req, sale) });
  });

  router.add('PUT', '/api/sales/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    const currentSale = r.getSale(db, Number(params.id));
    const confirmed = isSaleNonAmountEdit(currentSale, body)
      ? { anomalies: [], credit_warnings: [] }
      : assertSaleConfirmed(db, {
        date: body.date ?? currentSale.header.date,
        customer_id: body.customer_id ?? currentSale.header.customer_id,
        items: body.items ?? currentSale.items,
        tax_rate: body.tax_rate ?? currentSale.header.tax_rate,
        paid: body.paid,
        payment_method: body.payment_method ?? body.method,
        anomaly_note: body.anomaly_note,
        credit_note: body.credit_note,
      }, { excludeSaleId: Number(params.id) });
    body.anomalies = confirmed.anomalies;
    body.credit_warnings = confirmed.credit_warnings;
    r.updateSale(db, Number(params.id), body);
    const header = r.getSale(db, Number(params.id)).header;
    sendJson(res, 200, { data: withDraftWarnings({ ok: true }, 'customer', header.customer_id, header.date) });
  });

  router.add('DELETE', '/api/sales/:id', async (req, res, params) => {
    sendJson(res, 200, { data: r.deleteSale(db, Number(params.id)) });
  }, { roles: ['admin'] });

  // ---------- 退貨折讓（D9） ----------
  router.add('GET', '/api/returns', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const result = r.listReturns(db, {
      type: q.type ?? '',
      party_id: q.party_id ? Number(q.party_id) : null,
      from: q.from ?? '',
      to: q.to ?? '',
      q: q.q ?? '',
      ...parsePagination(q),
    });
    sendJson(res, 200, {
      data: maskReturnsForReader(req, result.rows),
      meta: { total: result.total, page: result.page, page_size: result.page_size, total_pages: result.total_pages },
    });
  });

  router.add('POST', '/api/returns', async (req, res) => {
    const body = await readJsonBody(req);
    const outcome = idempotentCreate(db, req, 'POST /api/returns', body, () => {
      confirmAnomalies('return', body);
      return r.createReturn(db, body);
    }, { status: 201 });
    if (!outcome.replay) {
      const kind = body.type === 'sales_return' ? 'customer' : 'supplier';
      outcome.payload = { data: withDraftWarnings(outcome.payload.data, kind, body.party_id, body.date) };
    }
    sendJson(res, outcome.status, outcome.payload,
      outcome.replay ? { 'Idempotent-Replay': 'true' } : {});
  });

  router.add('GET', '/api/returns/:id', async (req, res, params) => {
    sendJson(res, 200, { data: maskReturnsForReader(req, r.getReturn(db, Number(params.id))) });
  });

  router.add('PUT', '/api/returns/:id', async (req, res, params) => {
    const body = await readJsonBody(req);
    sendJson(res, 200, { data: maskReturnsForReader(req, r.updateReturn(db, Number(params.id), body)) });
  });

  router.add('DELETE', '/api/returns/:id', async (req, res, params) => {
    sendJson(res, 200, { data: r.deleteReturn(db, Number(params.id)) });
  }, { roles: ['admin'] });

  // ---------- 單據附件（Sprint 11 F5） ----------
  // admin/operator 可上傳與下載；刪除限 admin；reader 完全看不到（403 且寫稽核，
  // 單據詳情/列表 payload 亦不含附件資訊）。上傳為原始 body＋X-Filename 標頭。
  for (const [segment, docType] of [['purchases', 'purchase'], ['sales', 'sale'], ['returns', 'return']]) {
    router.add('GET', `/api/${segment}/:id/attachments`, async (req, res, params) => {
      sendJson(res, 200, { data: r.listAttachments(db, docType, Number(params.id)) });
    }, { roles: ['admin', 'operator'] });

    router.add('POST', `/api/${segment}/:id/attachments`, async (req, res, params) => {
      const data = await readRawBody(req, MAX_ATTACHMENT_BYTES);
      let filename = '';
      try { filename = decodeURIComponent(req.headers['x-filename'] ?? ''); } catch { filename = ''; }
      // 冪等：hash 以檔名＋內容 SHA256 為準，同鍵同檔 replay 原附件、同鍵異檔 409。
      const outcome = idempotentCreate(
        db, req, `POST /api/${segment}/${params.id}/attachments`,
        {
          filename,
          content_type: req.headers['content-type'] ?? '',
          size_bytes: data.length,
          sha256: createHash('sha256').update(data).digest('hex'),
        },
        () => r.createAttachment(db, {
          docType,
          docId: Number(params.id),
          filename,
          contentType: req.headers['content-type'] ?? '',
          data,
          user: req.user,
        }),
        { status: 201 },
      );
      sendJson(res, outcome.status, outcome.payload,
        outcome.replay ? { 'Idempotent-Replay': 'true' } : {});
    }, { roles: ['admin', 'operator'] });
  }

  router.add('GET', '/api/attachments/:id/download', async (req, res, params) => {
    const { row, data } = r.downloadAttachment(db, Number(params.id));
    res.writeHead(200, {
      'Content-Type': row.mime,
      'Content-Length': data.length,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.original_name)}`,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  }, { roles: ['admin', 'operator'] });

  router.add('DELETE', '/api/attachments/:id', async (req, res, params) => {
    sendJson(res, 200, { data: r.deleteAttachment(db, Number(params.id)) });
  }, { roles: ['admin'] });

  // ---------- 出貨單/進貨單列印（Sprint 11 F5） ----------
  // 列印資料以白名單組裝、不含成本；進貨單含進價，限 admin/operator（reader 403），
  // 出貨單金額 reader 本可見，全角色可列印。expand=1 展開 set 組成（不含零件成本）。
  router.add('GET', '/api/sales/:id/print', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const doc = r.salePrintDocument(db, Number(params.id), {
      expandComponents: q.expand === '1' || q.expand === 'true',
    });
    if (req.user?.role === 'reader' && doc.party) {
      doc.party = { ...doc.party, tax_id: '', phone: '', address: '', contact: '' };
    }
    sendJson(res, 200, { data: doc });
  });

  router.add('GET', '/api/purchases/:id/print', async (req, res, params) => {
    sendJson(res, 200, { data: r.purchasePrintDocument(db, Number(params.id)) });
  }, { roles: ['admin', 'operator'] });

  // ---------- 發票彙總匯出（Sprint 6） ----------
  router.add('GET', '/api/reports/invoice-summary', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const csv = r.invoiceSummaryCsv(db, {
      from: q.from ?? '',
      to: q.to ?? '',
      includePurchases: req.user?.role !== 'reader',
      maskTaxId: req.user?.role === 'reader',
    });
    const bom = '\uFEFF';
    const filename = '進銷存-發票彙總.csv';
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
      'Content-Length': Buffer.byteLength(bom + csv),
    });
    res.end(bom + csv);
  });

  // ---------- 結帳報表（Sprint 9 F2/F3） ----------
  router.add('GET', '/api/reports/payments-summary', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    if (q.format === 'csv') {
      sendCsv(res, '進銷存-收付款彙總.csv', r.paymentsSummaryCsv(db, {
        from: q.from ?? '', to: q.to ?? '',
        maskSupplierPayments: req.user?.role === 'reader',
      }));
      return;
    }
    const summary = r.paymentsSummary(db, {
      from: q.from ?? '', to: q.to ?? '',
      uncleared_checks: q.uncleared_checks === 'true' || q.uncleared_checks === '1',
      include_overdue_checks: q.include_overdue_checks === 'true' || q.include_overdue_checks === '1',
      today: q.today || null,
    });
    if (req.user?.role === 'reader') {
      // F2：reader 供應商付款金額遮蔽（比照應付帳齡），收款可見。
      const maskGroup = (g) => ({
        ...g,
        by_party: g.by_party.map((row) => ({ ...row, amount_twd: null })),
        by_method: g.by_method.map((row) => ({ ...row, amount_twd: null })),
        total_twd: null, cash_total: null, offset_total: null,
        breakdown: {
          cash_twd: null, check_twd: null, check_uncleared_twd: null,
          statement_twd: null, offset_twd: null,
        },
        bounced_total_twd: null,
      });
      summary.payments_out = maskGroup(summary.payments_out);
      summary.entries = summary.entries.map((row) => (
        row.kind === 'payment' ? { ...row, amount_twd: null } : row
      ));
      if (summary.uncleared_checks) {
        summary.uncleared_checks = {
          ...summary.uncleared_checks,
          entries: summary.uncleared_checks.entries.map((row) => (
            row.kind === 'payment' ? { ...row, amount_twd: null } : row
          )),
          payments_twd: null,
          total_twd: null,
          overdue_twd: null,
        };
      }
    }
    sendJson(res, 200, { data: summary });
  });

  router.add('GET', '/api/reports/inventory-valuation', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    if (q.format === 'csv') {
      sendCsv(res, '進銷存-存貨評價.csv', r.inventoryValuationCsv(db, {
        maskCosts: req.user?.role === 'reader',
      }));
      return;
    }
    sendJson(res, 200, { data: maskForReader(req, r.inventoryValuation(db)) });
  });

  router.add('GET', '/api/reports/inventory-flow', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    if (q.format === 'csv') {
      sendCsv(res, '進銷存-進銷存彙總.csv', r.inventoryFlowCsv(db, {
        from: q.from ?? '', to: q.to ?? '',
        maskPurchases: req.user?.role === 'reader',
      }));
      return;
    }
    const flow = r.inventoryFlowSummary(db, { from: q.from ?? '', to: q.to ?? '' });
    if (req.user?.role === 'reader') {
      const maskSection = (section) => ({
        ...section, net_twd: null, tax_twd: null, gross_twd: null, items_amount_twd: null,
      });
      flow.purchases = maskSection(flow.purchases);
      flow.purchase_returns = maskSection(flow.purchase_returns);
      flow.adjustments = { ...flow.adjustments, amount_in_twd: null };
      flow.by_product = flow.by_product.map((row) => ({
        ...row, purchase_amount_twd: null, purchase_return_amount_twd: null,
      }));
    }
    sendJson(res, 200, { data: flow });
  });

  // ---------- 對帳單 ----------
  router.add('GET', '/api/statements', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const statements = r.listStatements(db, { type: q.type ?? '', ...optionalPagination(q) });
    sendJson(res, 200, { data: statements });
  });

  router.add('POST', '/api/statements', async (req, res) => {
    const body = await readJsonBody(req);
    // 建對帳單為日常作業（operator 可），但冪等防重送；涵蓋關帳期間者限 admin（B-08）。
    const outcome = idempotentCreate(db, req, 'POST /api/statements', body, () => {
      const { closed_through: through } = getPeriodClose(db);
      if (through && typeof body.period_start === 'string' && body.period_start <= through
        && req.user?.role !== 'admin') {
        throw new AppError(
          `對帳期間涵蓋關帳期間（關帳至 ${through}），建立對帳單限管理者操作。`,
          'FORBIDDEN',
          { closed_through: through, period_start: body.period_start },
        );
      }
      const id = r.createStatement(db, {
        type: body.type,
        party_id: body.party_id,
        period_start: body.period_start,
        period_end: body.period_end,
        label: body.label,
        note: body.note,
      });
      return { id };
    });
    sendJson(res, outcome.status, outcome.payload,
      outcome.replay ? { 'Idempotent-Replay': 'true' } : {});
  });

  router.add('GET', '/api/statements/preview', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const preview = r.previewStatement(db, {
      type: q.type,
      party_id: q.party_id != null ? Number(q.party_id) : null,
      start: q.start,
      end: q.end,
    });
    sendJson(res, 200, { data: maskStatementForReader(req, preview, q.type) });
  });

  router.add('GET', '/api/statements/:id', async (req, res, params) => {
    const statement = r.getStatement(db, Number(params.id));
    sendJson(res, 200, { data: maskStatementForReader(req, statement) });
  });

  router.add('DELETE', '/api/statements/:id', async (req, res, params) => {
    r.deleteStatement(db, Number(params.id));
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: ['admin'] });

  router.add('POST', '/api/statements/:id/status', async (req, res, params) => {
    const body = await readJsonBody(req);
    // M1：對帳單作廢（解鎖期間、撤銷結清付款）限管理者。
    if (body.status === 'void' && req.user?.role !== 'admin') {
      throw new AppError('對帳單作廢限管理者操作。', 'FORBIDDEN', { status: body.status });
    }
    r.setStatementStatus(db, Number(params.id), body.status, {
      paid_date: body.paid_date ?? null,
      method: body.method ?? null,
      check_no: body.check_no ?? null,
      check_due_date: body.check_due_date ?? null,
    });
    sendJson(res, 200, { data: { ok: true } });
  });

  // ---------- 總覽 ----------
  router.add('GET', '/api/dashboard', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const d = new Date();
    const localToday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const dashboard = r.dashboard(db, q.today ?? localToday);
    // D1：唯讀角色不看進貨成本與毛利（進貨總額、毛利、毛利率設為 null）。
    if (req.user?.role === 'reader') {
      dashboard.purchases = { net: null, net_twd: null, count: dashboard.purchases.count };
      dashboard.gross_profit = null;
      dashboard.margin = null;
      if (dashboard.returns) dashboard.returns = { ...dashboard.returns, purchase_return_total: null, pending_total: null };
      if (dashboard.credit) {
        dashboard.credit = {
          ...dashboard.credit,
          overdue_total_twd: null,
          overdue_notes_total_twd: null,
          customers: dashboard.credit.customers.map((c) => ({
            ...c, credit_limit_twd: null, usage_ratio: null, over_twd: null,
          })),
        };
      }
    }
    sendJson(res, 200, { data: dashboard });
  });

  // ---------- 往來明細 ----------
  router.add('GET', '/api/ledger/:kind/:id', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const ledger = r.partyLedger(db, params.kind, Number(params.id), {
      from: q.from ?? '',
      to: q.to ?? '',
    });
    // D1（Sprint 2 補遮蔽，Milo 2026-12-11 定案）：唯讀角色看供應商往來明細時，
    // 進貨金額（net/tax/gross/twd/paid/balance）遮蔽為 null，否則可繞過進貨單的
    // 成本遮蔽直接看到各供應商進貨總額；客戶明細為銷貨金額，不遮蔽。
    // doc_no、date、currency 保留。
    if (req.user?.role === 'reader' && params.kind === 'supplier') {
      const maskRow = (row) => ({ ...row, net: null, tax: null, gross: null, twd: null, paid: null });
      sendJson(res, 200, {
        data: {
          rows: ledger.rows.map(maskRow),
          entries: (ledger.entries ?? []).map((entry) => ({
            ...entry, net: null, tax: null, amount: null, balance: null,
            pending_amount_twd: entry.pending_amount_twd == null ? entry.pending_amount_twd : null,
          })),
          totals: {
            ...ledger.totals, net: null, tax: null, gross: null, paid: null, balance: null,
            opening_balance: null, closing_balance: null,
            payments_total: null, returns_gross: null, refunds_total: null,
            notes_twd: null, notes_overdue_twd: null, exposure_twd: null,
          },
        },
      });
      return;
    }
    sendJson(res, 200, { data: ledger });
  });

  // ---------- 設定 ----------
  router.add('GET', '/api/settings', async (req, res, params) => {
    const rows = db.prepare('select key, value from settings').all();
    const settings = {};
    for (const row of rows) settings[row.key] = row.value;
    // M-2/B-07：非 admin 只回前端必要的公司資料與預設稅率（allowlist），
    // 備份路徑/狀態、遷移刪除清單等一律不外洩給 reader/operator。
    if (req.user?.role !== 'admin') {
      const allowed = ['company_name', 'company_tax_id', 'company_phone',
        'company_address', 'default_tax_rate'];
      const filtered = {};
      for (const key of allowed) if (key in settings) filtered[key] = settings[key];
      sendJson(res, 200, { data: filtered });
      return;
    }
    // 顯示實際解析後的絕對路徑，避免使用者誤判相對目錄的備份位置。
    const backupCfg = getBackupSettings(db);
    settings.backup_dir_resolved = backupCfg.backup_dir_resolved;
    settings.backup_secondary_dir_resolved = backupCfg.backup_secondary_dir_resolved;
    sendJson(res, 200, { data: settings });
  });

  router.add('PUT', '/api/settings', async (req, res) => {
    const body = await readJsonBody(req);
    const allowed = new Set(['company_name', 'company_tax_id', 'company_phone', 'company_address', 'default_tax_rate', 'auto_backup_enabled', 'backup_dir', 'backup_secondary_dir', 'backup_keep']);
    const entries = Object.entries(body).filter(([key]) => allowed.has(key));
    const SETTINGS_TEXT_CAPS = {
      company_name: ['公司名稱', 200], company_phone: ['公司電話', 50],
      company_address: ['公司地址', 500], backup_dir: ['備份目錄', 500],
      backup_secondary_dir: ['次要備份目錄', 500],
    };
    for (const [key, value] of entries) {
      if (SETTINGS_TEXT_CAPS[key] && String(value).length > SETTINGS_TEXT_CAPS[key][1]) {
        throw new AppError(
          `${SETTINGS_TEXT_CAPS[key][0]}不可超過 ${SETTINGS_TEXT_CAPS[key][1]} 字元。`,
          'BAD_REQUEST', { [key]: value },
        );
      }
      if (key === 'default_tax_rate') normalizeTaxRate(Number(value), { defaultRate: 0.05 });
      if (key === 'backup_keep' && (!Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 365)) {
        throw new AppError('備份保留份數須為 1–365 的整數。', 'BAD_REQUEST', { backup_keep: value });
      }
      if (key === 'auto_backup_enabled' && !['0', '1', 0, 1, true, false].includes(value)) {
        throw new AppError('自動備份開關須為 0 或 1。', 'BAD_REQUEST', { auto_backup_enabled: value });
      }
    }
    // L4：次要（異地）目錄不可與主備份目錄相同（不算異地、prune 互擾）。
    {
      const currentCfg = getBackupSettings(db);
      const merged = Object.fromEntries(entries.map(([k, v]) => [k, String(v)]));
      const primary = resolveBackupDir(merged.backup_dir ?? currentCfg.backup_dir);
      const secondaryRaw = merged.backup_secondary_dir ?? currentCfg.backup_secondary_dir;
      const secondary = secondaryRaw ? resolveBackupDir(secondaryRaw) : '';
      const norm = (x) => (process.platform === 'win32' ? resolve(x).toLowerCase() : resolve(x));
      if (secondary && norm(secondary) === norm(primary)) {
        throw new AppError(
          '次要（異地）備份目錄不可與主備份目錄相同，請改設不同目錄（外接硬碟或雲端同步資料夾）。',
          'BAD_REQUEST', { backup_secondary_dir: secondaryRaw },
        );
      }
    }
    const before = Object.fromEntries(db.prepare('select key, value from settings').all().filter((row) => allowed.has(row.key)).map((row) => [row.key, row.value]));
    tx(db, () => {
      for (const [key, value] of entries) {
        db.prepare('insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value').run(key, key === 'auto_backup_enabled' ? (value === true || value === 1 || value === '1' ? '1' : '0') : String(value));
      }
      const after = Object.fromEntries(db.prepare('select key, value from settings').all().filter((row) => allowed.has(row.key)).map((row) => [row.key, row.value]));
      if (JSON.stringify(before) !== JSON.stringify(after)) writeAudit(db, { action: 'update', table: 'settings', before, after });
    });
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: ['admin'] });

  // F1：期間關帳狀態（全角色可讀，總覽/設定顯示）與關帳/解鎖（限 admin）。
  router.add('GET', '/api/settings/period-close', async (req, res, params) => {
    sendJson(res, 200, {
      data: { ...getPeriodClose(db), default_through: defaultCloseThrough() },
    });
  });

  router.add('POST', '/api/settings/period-close', async (req, res) => {
    const body = await readJsonBody(req);
    sendJson(res, 200, {
      data: closePeriod(db, {
        through: body.through, note: body.note, confirm_future: body.confirm_future,
      }),
    });
  }, { roles: ['admin'] });

  router.add('POST', '/api/settings/period-close/reopen', async (req, res) => {
    const body = await readJsonBody(req);
    sendJson(res, 200, { data: reopenPeriod(db, { reason: body.reason }) });
  }, { roles: ['admin'] });

  router.add('POST', '/api/settings/backup', async (req, res) => {
    const cfg = getBackupSettings(db);
    const dir = resolveBackupDir(cfg.backup_dir);
    // 附件缺檔時為降級備份，結果明示缺檔清單與警示（不靜默缺檔）。
    const report = backupDbWithReport(db, dir);
    // N2：手動保留份數讀 backup_keep 設定，prune 不刪回復點/自動備份。
    pruneBackups(dir, cfg.backup_keep, { excludePaths: [report.path] });
    sendJson(res, 200, {
      data: {
        path: report.path,
        degraded: report.degraded,
        missing_attachments: report.missing_attachments,
        warning: [report.warning, report.restore_limit_warning].filter(Boolean).join('；') || null,
      },
    });
  }, { roles: ['admin'] });

  router.add('POST', '/api/settings/backup/auto-now', async (req, res) => {
    const result = runAutoBackup(db);
    sendJson(res, result.path ? 200 : 500, { data: result });
  }, { roles: ['admin'] });

  router.add('POST', '/api/settings/reset', async (req, res) => {
    const body = await readJsonBody(req);
    if (body.confirm !== '重建空白資料庫') throw new AppError('確認文字不符，未執行重設。', 'BAD_REQUEST');
    sendJson(res, 200, { data: resetDb(db, getBackupSettings(db).backup_dir) });
  }, { roles: ['admin'] });

  router.add('POST', '/api/settings/restore', async (req, res) => {
    // 備份包含附件，串流寫入暫存檔（不佔記憶體）；上限與 restoreDb 共用
    // MAX_RESTORE_BYTES（2 GiB，與 zip 解壓總量上限一致，N8）。
    // 接受 zip 備份包與舊版純 .db（restoreDb 依檔頭判斷並驗證）。
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > MAX_RESTORE_BYTES) {
      req.resume?.();
      throw new AppError(RESTORE_LIMIT_MESSAGE, 'PAYLOAD_TOO_LARGE');
    }
    const dir = mkdtempSync(join(tmpdir(), 'inventory-restore-'));
    const file = join(dir, 'upload.bin');
    try {
      let size = 0;
      const out = createWriteStream(file);
      try {
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_RESTORE_BYTES) {
            throw new AppError(RESTORE_LIMIT_MESSAGE, 'PAYLOAD_TOO_LARGE');
          }
          if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
        }
      } finally {
        await new Promise((resolve) => out.end(resolve));
      }
      if (!size) throw new AppError('請選擇備份檔（zip 備份包或舊版 .db）。', 'BAD_REQUEST');
      const result = restoreDb(db, file, getBackupSettings(db).backup_dir);
      sendJson(res, 200, { data: result });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, { roles: ['admin'] });

  router.add('GET', '/api/settings/backup/download', async (req, res) => {
    // E3：下載前先即時產生備份（含目前全部資料），檔名含產生時間，
    // 不再下載可能落後於目前資料的最近一次自動備份。
    const cfg = getBackupSettings(db);
    const dir = resolveBackupDir(cfg.backup_dir);
    const report = backupDbWithReport(db, dir);
    const filePath = report.path;
    pruneBackups(dir, cfg.backup_keep, { excludePaths: [filePath] });
    const latest = filePath.split(/[\\/]/).pop();
    // L7：Content-Length 供瀏覽器顯示進度/驗證完整；檔名以 RFC 5987
    // filename* 傳中文原名，filename 為 ASCII 備援（舊瀏覽器）。
    const asciiFallback = latest.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '_');
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': statSync(filePath).size,
      'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(latest)}`,
      // 降級備份（附件缺檔）/超過還原上限以標頭明示，前端下載後警示使用者。
      ...(report.degraded ? { 'X-Backup-Degraded': '1' } : {}),
      ...([report.warning, report.restore_limit_warning].filter(Boolean).length
        ? {
          'X-Backup-Warning': encodeURIComponent(
            [report.warning, report.restore_limit_warning].filter(Boolean).join('；'),
          ),
        }
        : {}),
    });
    const stream = createReadStream(filePath);
    stream.on('error', (err) => {
      console.error('備份下載串流失敗：', err);
      if (!res.headersSent) sendError(res, err);
      else res.destroy();
    });
    stream.pipe(res);
  }, { roles: ['admin'] });

  router.add('GET', '/api/settings/audit', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const limit = Math.max(1, Math.min(200, Number(q.limit ?? 50) || 50));
    const where = [];
    const values = [];
    if (q.action) { where.push('action = ?'); values.push(q.action); }
    if (q.q?.trim()) {
      where.push("(table_name like ? escape '\\' or action like ? escape '\\' or coalesce(note, '') like ? escape '\\' or cast(record_id as text) like ? escape '\\')");
      const like = `%${q.q.trim().replace(/[\\%_]/g, '\\$&')}%`;
      values.push(like, like, like, like);
    }
    const rows = db.prepare(`select a.id, a.at, a.action, a.table_name, a.record_id, a.before_json, a.after_json, a.note, a.user_id, u.username
                                 from audit_log a left join users u on u.id = a.user_id ${where.length ? `where ${where.join(' and ')}` : ''} order by a.at desc limit ?`).all(...values, limit);
    sendJson(res, 200, { data: rows });
  }, { roles: ['admin'] });

  // ---------- CSV 匯出 / 匯入 ----------
  router.add('GET', '/api/settings/csv/export', async (req, res, params) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const type = q.type ?? '';
    let csv = '';
    let filename = '';

    if (type === 'products') {
      const rows = r.listProducts(db, { includeInactive: true }).map((p) => ({
        ...p,
        components: p.product_type === 'set'
          ? (p.components ?? []).map((c) => `${c.component_sku}:${c.qty_per_set}`).join(';')
          : '',
      }));
      csv = toCsv(rows, ['id', 'sku', 'barcode', 'name', 'spec', 'material', 'product_type', 'price_unit', 'default_sale_price_twd', 'components', 'component_summary', 'buildable_qty', 'safety_stock', 'note', 'is_active']);
      filename = '進銷存-商品.csv';
    } else if (type === 'suppliers') {
      const rows = r.listParties(db, 'supplier', { includeInactive: true });
      csv = toCsv(rows, ['id', 'name', 'contact', 'phone', 'mobile', 'fax', 'address', 'tax_id', 'payment_type', 'note', 'is_active']);
      filename = '進銷存-供應商.csv';
    } else if (type === 'customers') {
      const rows = r.listParties(db, 'customer', { includeInactive: true });
      csv = toCsv(rows, ['id', 'name', 'contact', 'phone', 'mobile', 'fax', 'address', 'tax_id', 'note', 'is_active']);
      filename = '進銷存-客戶.csv';
    } else if (type === 'purchases') {
      const rows = db.prepare(`select p.doc_no, p.date, s.name supplier_name, p.import_mode, p.tax_rate, p.tax_in_cost, p.customs_duty_twd, p.freight_twd, p.paid, p.paid_amount_twd, p.supplier_invoice_no, p.supplier_invoice_date, p.note, p.source_currency, p.source_amount, p.source_exchange_rate, pr.name product_name, pr.spec product_spec, pr.material product_material, pr.sku product_sku, pi.qty, pi.price_unit, pi.unit_price_twd, pi.note item_note from purchases p join suppliers s on s.id=p.supplier_id join purchase_items pi on pi.purchase_id=p.id join products pr on pr.id=pi.product_id order by p.date,p.id,pi.id`).all();
      // E1：唯讀角色匯出進貨 CSV 時，全部成本欄位留空（單價、已付、關稅、運費、原幣金額與匯率）。
      if (req.user?.role === 'reader') for (const row of rows) { row.unit_price_twd = ''; row.paid_amount_twd = ''; row.customs_duty_twd = ''; row.freight_twd = ''; row.source_amount = ''; row.source_exchange_rate = ''; }
      csv = toCsv(rows, ['doc_no', 'date', 'supplier_name', 'import_mode', 'tax_rate', 'tax_in_cost', 'customs_duty_twd', 'freight_twd', 'paid', 'paid_amount_twd', 'supplier_invoice_no', 'supplier_invoice_date', 'note', 'source_currency', 'source_amount', 'source_exchange_rate', 'product_name', 'product_spec', 'product_material', 'product_sku', 'qty', 'price_unit', 'unit_price_twd', 'item_note']);
      filename = '進銷存-進貨單.csv';
    } else if (type === 'sales') {
      const rows = db.prepare(`select s.doc_no, s.date, c.name customer_name, s.tax_rate, s.paid, s.paid_amount_twd, s.invoice_no, s.invoice_date, s.invoice_status, s.note, pr.name product_name, pr.spec product_spec, pr.material product_material, pr.sku product_sku, si.qty, si.price_unit, si.unit_price_twd, si.note item_note from sales s join customers c on c.id=s.customer_id join sale_items si on si.sale_id=s.id join products pr on pr.id=si.product_id order by s.date,s.id,si.id`).all();
      csv = toCsv(rows, ['doc_no', 'date', 'customer_name', 'tax_rate', 'paid', 'paid_amount_twd', 'invoice_no', 'invoice_date', 'invoice_status', 'note', 'product_name', 'product_spec', 'product_material', 'product_sku', 'qty', 'price_unit', 'unit_price_twd', 'item_note']);
      filename = '進銷存-銷貨單.csv';
    } else {
      sendJson(res, 400, { error: '不支援的資料類型' });
      return;
    }

    const bom = '\uFEFF'; // UTF-8 BOM，讓 Excel 正確顯示中文
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
      'Content-Length': Buffer.byteLength(bom + csv),
    });
    res.end(bom + csv);
  }, { roles: ['admin', 'operator'] }); // B-07：全量匯出（含個資）限 admin/operator

  router.add('POST', '/api/settings/csv/preview', async (req, res) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const type = q.type ?? '';
    const rawBody = await readTextBody(req);
    const parsed = parseCsvText(rawBody);
    const rows = csvRows(db, r, type, parsed);
    sendJson(res, 200, { data: { rows: rows.map(({ data, ...item }) => item), ready: rows.filter((x) => x.status === 'ready').length, skipped: rows.filter((x) => x.status === 'skip').length, errors: rows.filter((x) => x.status === 'error').length, anomaly_rows: rows.filter((x) => x.status === 'ready' && x.anomalies?.length).length } });
  }, { roles: ['admin'] }); // B-06：CSV 匯入（含預覽）限 admin

  router.add('POST', '/api/settings/csv/import', async (req, res) => {
    const q = parseQuery(req.url.split('?')[1] || '');
    const type = q.type ?? '';
    const parsed = parseCsvText(await readTextBody(req));
    if (q.confirm !== '1') throw new AppError('請先預覽並確認 CSV 匯入內容。', 'BAD_REQUEST');
    const importNote = typeof q.note === 'string' ? q.note.trim() : '';
    if (importNote.length > 2000) {
      throw new AppError('匯入備註不可超過 2000 字元。', 'BAD_REQUEST', { note_length: importNote.length });
    }
    const plan = csvRows(db, r, type, parsed);
    // B-09：有異常列（補登/未來/0 元/低於成本等）時匯入備註必填，確認後寫入稽核。
    const anomalyRows = plan.filter((x) => x.status === 'ready' && x.anomalies?.length);
    if (anomalyRows.length && !importNote) {
      const labels = [...new Set(anomalyRows.flatMap((x) => x.anomalies.map((a) => a.label)))];
      throw new AppError(
        `匯入內容含需確認異常（${labels.join('、')}，共 ${anomalyRows.length} 列），請填寫匯入備註說明後再確認匯入。`,
        'BAD_REQUEST',
        { code: 'CSV_ANOMALY_NOTE_REQUIRED', anomaly_rows: anomalyRows.length, labels },
      );
    }
    const imported = [];
    const errors = plan.filter((x) => x.status === 'error');
    const readyRows = plan.filter((x) => x.status === 'ready');
    const sourceMap = new Map();
    if (['purchases', 'sales'].includes(type)) {
      for (const row of parsed.rows) {
        const source = String(row.source_doc_no || row.doc_no || '').trim();
        if (source) sourceMap.set(source, [...(sourceMap.get(source) ?? []), row]);
      }
    }
    tx(db, () => {
      if (type === 'products') {
        // 兩階段：先建立零件列，再建立 set 列並一次帶入組成（零件列可能排在
        // set 後面；set 空組成已於驗證階段列入錯誤，createProduct 亦擋）。
        // 組成 SKU 解析大小寫不敏感，與驗證階段一致（舊資料可能有小寫 SKU）。
        const rowTypeOf = (row) => row.product_type || (row.price_unit === 'set' ? 'set' : 'part');
        const orderedRows = [
          ...readyRows.filter((item) => rowTypeOf(parsed.rows[item.row - 2]) !== 'set'),
          ...readyRows.filter((item) => rowTypeOf(parsed.rows[item.row - 2]) === 'set'),
        ];
        // B-10：組成 SKU 預載對照表（大小寫不敏感），新建商品即時補入。
        const idBySkuUpper = new Map();
        for (const prod of db.prepare('select id, sku from products where sku is not null order by id').all()) {
          const key = String(prod.sku).toUpperCase();
          if (!idBySkuUpper.has(key)) idBySkuUpper.set(key, prod.id);
        }
        for (const item of orderedRows) {
          const row = parsed.rows[item.row - 2];
          try {
            // createProduct 自帶交易（失敗整列回滾），不需再包一層 savepoint。
            {
              let components;
              if (rowTypeOf(row) === 'set') {
                const parsedComponents = parseCsvComponents(row.components);
                if (parsedComponents.error) throw new Error(parsedComponents.error);
                components = parsedComponents.entries.map((c) => {
                  const componentId = idBySkuUpper.get(c.sku);
                  if (!componentId) throw new Error(`找不到組成零件 SKU「${c.sku}」`);
                  return { component_product_id: componentId, qty_per_set: c.qty_per_set };
                });
              }
              const id = r.createProduct(db, { name: row.name, spec: row.spec || null, material: row.material || null, product_type: row.product_type || undefined, price_unit: row.price_unit || undefined, default_sale_price_twd: row.default_sale_price_twd ? Number(row.default_sale_price_twd) : null, safety_stock: Number(row.safety_stock || 0), note: row.note || null, sku: row.sku || null, barcode: row.barcode || null, components });
              if (row.sku?.trim()) idBySkuUpper.set(row.sku.trim().toUpperCase(), id);
              // 新建預設 is_active=1，僅停用列需再更新（避免每列多一次寫入＋稽核）。
              if (row.is_active != null && row.is_active !== '' && Number(row.is_active) !== 1) r.updateProduct(db, id, { is_active: Number(row.is_active) });
            }
            imported.push(item.row);
          } catch (err) { errors.push({ row: item.row, status: 'error', reason: err.message }); }
        }
      } else if (['suppliers', 'customers'].includes(type)) {
        for (const item of readyRows) {
          const row = parsed.rows[item.row - 2];
          try {
            const kind = type === 'suppliers' ? 'supplier' : 'customer';
            const id = r.createParty(db, kind, { ...row, name: row.name, payment_type: row.payment_type || 'monthly' });
            if (row.is_active != null && row.is_active !== '' && Number(row.is_active) !== 1) r.updateParty(db, kind, id, { is_active: Number(row.is_active) });
            imported.push(item.row);
          } catch (err) { errors.push({ row: item.row, status: 'error', reason: err.message }); }
        }
      } else {
        // B-10：往來對象與商品預載對照表，避免逐單逐列全表掃描。
        const partyTable0 = type === 'purchases' ? 'suppliers' : 'customers';
        const partyIdByName = new Map();
        for (const party of db.prepare(`select id, name from ${partyTable0} order by id`).all()) {
          if (!partyIdByName.has(party.name)) partyIdByName.set(party.name, party.id);
        }
        const productIdBySkuUpper = new Map();
        const productIdByNormKey = new Map();
        for (const prod of db.prepare('select id, sku, norm_key from products order by id').all()) {
          if (prod.sku) {
            const key = String(prod.sku).toUpperCase();
            if (!productIdBySkuUpper.has(key)) productIdBySkuUpper.set(key, prod.id);
          }
          if (prod.norm_key && !productIdByNormKey.has(prod.norm_key)) {
            productIdByNormKey.set(prod.norm_key, prod.id);
          }
        }
        const sources = [...new Set(readyRows.map((x) => x.source_doc_no))];
        for (const source of sources) {
          const rows = sourceMap.get(source) ?? [];
          try {
            tx(db, () => {
            const first = rows[0];
            const partyName = type === 'purchases' ? first.supplier_name : first.customer_name;
            const party = { id: partyIdByName.get(partyName) };
            const items = rows.map((row) => {
              const rowSku = typeof row.product_sku === 'string' && row.product_sku.trim() ? row.product_sku.trim().toUpperCase() : '';
              const productId = rowSku
                ? productIdBySkuUpper.get(rowSku)
                : productIdByNormKey.get(r.normalizeProductKey(row.product_name, row.product_spec ?? '', row.product_material ?? ''));
              if (!productId) throw new Error(rowSku ? `找不到 SKU 為「${rowSku}」的商品` : `找不到商品「${row.product_name}」`);
              return { product_id: productId, qty: Number(row.qty), price_unit: row.price_unit || 'pcs', unit_price_twd: Number(row.unit_price_twd), note: row.item_note || null };
            });
            if (type === 'purchases') {
              const purchase = r.createPurchase(db, { source_doc_no: source, supplier_id: party.id, date: first.date, import_mode: first.import_mode || 'overseas', tax_rate: Number(first.tax_rate || 0), tax_in_cost: Number(first.tax_in_cost || 0), customs_duty_twd: Number(first.customs_duty_twd || 0), freight_twd: Number(first.freight_twd || 0), source_currency: first.source_currency || null, source_amount: first.source_amount || null, source_exchange_rate: first.source_exchange_rate || null, supplier_invoice_no: first.supplier_invoice_no || null, supplier_invoice_date: first.supplier_invoice_date || null, note: first.note || null, items });
              if (Number(first.paid_amount_twd) > 0) r.addPayment(db, 'purchase', purchase.id, { amount_twd: Number(first.paid_amount_twd), paid_date: first.date, note: 'CSV 匯入' });
              else if (first.paid === '1') r.updatePurchase(db, purchase.id, { paid: 1, payment_note: 'CSV 匯入' });
            }
            else {
              const sale = r.createSale(db, { source_doc_no: source, customer_id: party.id, date: first.date, tax_rate: Number(first.tax_rate || 0.05), invoice_no: first.invoice_no || null, invoice_date: first.invoice_date || null, invoice_status: first.invoice_status || null, note: first.note || null, items });
              if (Number(first.paid_amount_twd) > 0) r.addPayment(db, 'sale', sale.id, { amount_twd: Number(first.paid_amount_twd), paid_date: first.date, note: 'CSV 匯入' });
              else if (first.paid === '1') r.updateSale(db, sale.id, { paid: 1, payment_note: 'CSV 匯入' });
            }
            });
            imported.push(source);
          } catch (err) { errors.push({ source_doc_no: source, status: 'error', reason: err.message }); }
        }
      }
      // B-09：每次確認匯入寫一筆稽核；異常清單與匯入備註一併留痕。
      const skippedCount = plan.filter((x) => x.status === 'skip').length;
      const anomalySummary = anomalyRows.length
        ? `異常確認：${[...new Set(anomalyRows.flatMap((x) => x.anomalies.map((a) => `${a.code}（${a.label}）`)))].join('、')}，共 ${anomalyRows.length} 列`
        : '無異常列';
      writeAudit(db, {
        action: 'import',
        table: 'csv_import',
        after: {
          type, imported: imported.length, skipped: skippedCount,
          errors: errors.length, anomaly_rows: anomalyRows.length,
        },
        note: `CSV 匯入（${type}）：新增 ${imported.length}、略過 ${skippedCount}、錯誤 ${errors.length}；${anomalySummary}`
          + `${importNote ? `；匯入備註：${importNote}` : ''}`,
      });
    });
    sendJson(res, 200, { data: { imported: imported.length, skipped: plan.filter((x) => x.status === 'skip').length, errors, total: plan.length, anomaly_rows: anomalyRows.length } });
  }, { roles: ['admin'] }); // B-06：CSV 匯入限 admin

  return r;
}

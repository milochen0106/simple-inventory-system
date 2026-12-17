// 進貨單：建立、查詢、成本分攤與移動平均入庫。
//
// 核心規則：一筆進貨明細更新商品 stock_qty / avg_cost_milli（加權移動平均，毫分/個）。
//   subtotal_twd = Σ amount_twd
//   tax_twd      = taxOf(subtotal_twd, tax_rate)            （BigInt 有理數）
//   total_twd    = subtotal_twd + tax_twd
//   overhead     = 關稅 + 運費 + (tax_in_cost ? tax_twd : 0)
//   share        = apportion(各列 amount_twd 權重, overhead)
//   landed_unit_cost_milli = (amount_twd + share) × 1000 ÷ qty（毫分，half-up 至毫分）
//
// 全台幣計價（Sprint 3）：金額整數分、單位成本整數毫分（M4）；原幣別僅備註欄記錄，不參與計算。
// 海外模式（import_mode='overseas'）後端強制 tax_rate=0、tax_in_cost=0（D4）。
import { AppError } from '../errors.mjs';
import { assertItemCount, assertTextLength, MAX_NOTE_LENGTH } from './text-limits.mjs';
import { deleteAttachmentRowsForDoc, removeAttachmentFiles } from './attachments.mjs';
import { nextDocNo, nowIso, tx, writeAudit } from '../db.mjs';
import {
  apportion, decimalPlaces, lineAmount, taxOf, unitCostMilliFromTotal,
} from '../../shared/domain.mjs';
import { getProduct } from './products.mjs';
import { getParty } from './parties.mjs';
import { assertPeriodUnlocked } from './statements.mjs';
import { rebuildInventory } from './inventory.mjs';
import { pagedQuery } from './pagination.mjs';
import { addPayment, assertNoPayments, assertTotalCoversPaid, hasPayments, syncDocPayment } from './payments.mjs';
import { normalizeTaxRate as normalizeTaxRateWhitelist } from './tax-rate.mjs';
import { assertInvoiceNoUnique, normalizePurchaseInvoice } from './invoice.mjs';
import { assertNoLinkedReturns, assertReturnsWithinItems } from './returns.mjs';
import { anomalyAuditNote, assertNotClosed } from './controls.mjs';
import {
  assertDateInRange, computeDueDate, requireDateStr, termsFromParty,
} from './payment-terms.mjs';
import { assertExpectedVersion, nextUpdatedAt } from './version.mjs';
import {
  assertMoneyBound, assertPartyActive, assertProductActive, assertQtyBound,
  likePattern, MAX_UNIT_PRICE_CENTS, sumMoney,
} from './guards.mjs';

const PRICE_UNITS = new Set(['pcs']);

// 與 src/db.mjs 的 parseDate 相同規則；該函式未匯出，這裡內嵌一份。
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function optionalText(value) {
  if (value == null || value === '') return null;
  assertTextLength(value, '備註', MAX_NOTE_LENGTH);
  return String(value);
}

/** 驗證日期為真實存在的 YYYY-MM-DD，回傳正規化字串。 */
function normalizeDate(value) {
  const m = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
  if (m) assertDateInRange(value, '進貨單日期');
  if (!m) {
    throw new AppError(
      `日期「${value}」格式不正確，應為 YYYY-MM-DD（例：2026-12-03）。`,
      'BAD_REQUEST',
      { date: value },
    );
  }

  const [, y, mo, d] = m;
  const probe = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (
    probe.getUTCFullYear() !== Number(y)
    || probe.getUTCMonth() !== Number(mo) - 1
    || probe.getUTCDate() !== Number(d)
  ) {
    throw new AppError(
      `日期「${value}」不存在，請確認年月日是否正確。`,
      'BAD_REQUEST',
      { date: value },
    );
  }

  return assertDateInRange(`${y}-${mo}-${d}`, '進貨單日期');
}

function normalizeQty(value, index, { allowFractional = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new AppError(
      `第 ${index + 1} 列數量必須大於 0`,
      'BAD_REQUEST',
      { index: index + 1, qty: value },
    );
  }
  assertQtyBound(value, `第 ${index + 1} 列數量`); // 中-5：數量上限
  // L-1：pcs 數量一律整數。allowFractional 僅供編輯沿用既有明細。
  if (!Number.isInteger(value)) {
    if (allowFractional && decimalPlaces(value) <= 3) return value;
    throw new AppError(
      `第 ${index + 1} 列數量必須是整數（pcs 以個計，不可填小數）`,
      'BAD_REQUEST',
      { index: index + 1, qty: value },
    );
  }
  return value;
}

function normalizeUnitPrice(value, index) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new AppError(
      `第 ${index + 1} 列單價不可為負`,
      'BAD_REQUEST',
      { index: index + 1, unit_price_twd: value },
    );
  }
  if (!Number.isInteger(value)) {
    throw new AppError(
      `第 ${index + 1} 列單價必須是整數（分）`,
      'BAD_REQUEST',
      { index: index + 1, unit_price_twd: value },
    );
  }
  return assertMoneyBound(value, `第 ${index + 1} 列單價`, {
    max: MAX_UNIT_PRICE_CENTS, field: 'unit_price_twd',
  });
}

function normalizePriceUnit(value, index) {
  const unit = value ?? 'pcs';
  if (!PRICE_UNITS.has(unit)) {
    throw new AppError(
      `第 ${index + 1} 列進貨計價單位「${unit}」不正確，進貨只能進零件（pcs）；set 套件不可進貨，100pcs 已移除`,
      'BAD_REQUEST',
      { index: index + 1, price_unit: unit },
    );
  }
  return unit;
}

/**
 * 驗證並正規化明細，同時算出每列 amount_twd。
 * 驗證順序：qty → unit_price_twd → price_unit → product_id 存在。
 */
function normalizeItems(db, items, opts = {}) {
  const { enforceActive = false } = opts; // 中-1；opts.allowFractional 供 L-1 沿用明細
  if (!Array.isArray(items) || items.length === 0) {
    throw new AppError('至少需要一個品項', 'BAD_REQUEST', { items });
  }
  assertItemCount(items);

  return items.map((raw, index) => {
    const item = raw ?? {};
    const qty = normalizeQty(item.qty, index, opts);
    const unitPrice = normalizeUnitPrice(item.unit_price_twd, index);
    const priceUnit = normalizePriceUnit(item.price_unit, index);
    const product = getProduct(db, item.product_id);
    if (enforceActive) assertProductActive(product); // 中-1：停用商品禁新交易
    // SET-8：進貨只能進零件，set 套件回 400。
    if (product.product_type === 'set') {
      throw new AppError(
        `第 ${index + 1} 列商品「${product.name}」是 set 套件，不可進貨；請改進其組成零件`,
        'BAD_REQUEST',
        { index: index + 1, product_id: product.id, product_type: 'set' },
      );
    }

    return {
      product_id: product.id,
      qty,
      price_unit: priceUnit,
      unit_price_twd: unitPrice,
      amount_twd: lineAmount(qty, unitPrice, priceUnit),
      note: optionalText(item.note),
    };
  });
}

function normalizeImportMode(value) {
  const mode = value ?? 'overseas';
  if (mode !== 'overseas' && mode !== 'local') {
    throw new AppError(
      '「進貨模式」必須是 overseas（海外進口）或 local（本土進貨）',
      'BAD_REQUEST',
      { import_mode: value },
    );
  }
  return mode;
}

const DECIMAL_TEXT = /^\d+(\.\d+)?$/;

/**
 * 原幣別備註三欄（C-3）：全填或全空、不參與計算，十進位字串儲存。
 * 回傳 { source_currency, source_amount, source_exchange_rate }（皆字串或皆 null）。
 */
function normalizeSourceMemo(data) {
  const raw = [data.source_currency, data.source_amount, data.source_exchange_rate]
    .map((v) => (v == null || String(v).trim() === '' ? null : String(v).trim()));
  const filled = raw.filter((v) => v !== null).length;
  if (filled === 0) {
    return { source_currency: null, source_amount: null, source_exchange_rate: null };
  }
  if (filled !== 3) {
    throw new AppError(
      '原幣別備註（幣別、原幣金額、匯率）須全部填寫或全部留空',
      'BAD_REQUEST',
      { source_currency: raw[0], source_amount: raw[1], source_exchange_rate: raw[2] },
    );
  }
  const [currency, amount, rate] = raw;
  if (!/^[A-Za-z]{3}$/.test(currency)) {
    throw new AppError('原幣別須為 3 碼字母（例：CNY、USD）', 'BAD_REQUEST', { source_currency: currency });
  }
  if (!DECIMAL_TEXT.test(amount)) {
    throw new AppError('原幣金額須為非負十進位數字', 'BAD_REQUEST', { source_amount: amount });
  }
  if (!DECIMAL_TEXT.test(rate) || Number(rate) <= 0) {
    throw new AppError('原幣匯率須為大於 0 的十進位數字', 'BAD_REQUEST', { source_exchange_rate: rate });
  }
  return {
    source_currency: currency.toUpperCase(),
    source_amount: amount,
    source_exchange_rate: rate,
  };
}

/** D4：海外模式強制 tax_rate=0、tax_in_cost=0；本土照常。 */
function applyImportModeRules(importMode, taxRate, taxInCost) {
  if (importMode === 'overseas') return { taxRate: 0, taxInCost: 0 };
  return { taxRate, taxInCost };
}

function normalizeTaxRate(value, existingRate = undefined, importMode = 'local') {
  // D4/D16：海外模式稅率由後端強制歸零，不對傳入值做白名單檢查。
  if (importMode === 'overseas') return 0;
  return normalizeTaxRateWhitelist(value, { defaultRate: 0, existingRate });
}

function normalizeTaxInCost(value) {
  if (value == null) return 0;
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new AppError(
    '「稅額計入成本」必須是 0 或 1',
    'BAD_REQUEST',
    { tax_in_cost: value },
  );
}

function normalizeFee(value, label, field) {
  const cents = value ?? 0;
  if (
    typeof cents !== 'number'
    || !Number.isFinite(cents)
    || !Number.isInteger(cents)
    || cents < 0
  ) {
    throw new AppError(
      `${label}必須是大於或等於 0 的整數（分）`,
      'BAD_REQUEST',
      { [field]: value },
    );
  }
  return assertMoneyBound(cents, label, { field });
}

/** 由明細與單頭條件算出所有金額（全台幣分），回傳含每列分攤額 shares。 */
function computeTotals(items, {
  tax_rate: taxRate,
  tax_in_cost: taxInCost,
  customs_duty_twd: customsDuty,
  freight_twd: freight,
}) {
  const subtotalTwd = sumMoney(items.map((item) => item.amount_twd), '進貨未稅合計');
  const taxTwd = taxOf(subtotalTwd, taxRate);
  const totalTwd = sumMoney([subtotalTwd, taxTwd], '進貨含稅總額');
  const overheadTwd = sumMoney(
    [customsDuty, freight, taxInCost ? taxTwd : 0], '進貨附加成本合計',
  );
  const shares = apportion(
    items.map((item) => ({ amountTwd: item.amount_twd })),
    overheadTwd,
  );
  const totalCostTwd = sumMoney([subtotalTwd, overheadTwd], '進貨總成本');
  return {
    subtotal_twd: subtotalTwd,
    tax_twd: taxTwd,
    total_twd: totalTwd,
    total_cost_twd: totalCostTwd,
    shares,
  };
}

/** 逐列寫入 purchase_items；商品庫存/成本由 rebuildInventory 統一重算。 */
function insertItemsAndApplyStock(db, purchaseId, items, shares) {
  const insertItem = db.prepare(
    `insert into purchase_items
       (purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_milli, note)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  items.forEach((item, index) => {
    const landedUnitCost = unitCostMilliFromTotal(item.amount_twd + shares[index], item.qty);

    insertItem.run(
      purchaseId,
      item.product_id,
      item.qty,
      item.price_unit,
      item.unit_price_twd,
      item.amount_twd,
      landedUnitCost,
      item.note,
    );

  });
}

/** 中-6：來源單號重複回 409（取代唯一索引 raw SQLITE 錯誤）。 */
export function assertSourceDocNoUnique(db, table, sourceDocNo, excludeId = null) {
  const value = sourceDocNo == null ? '' : String(sourceDocNo).trim();
  if (!value) return;
  const existing = db.prepare(
    `select id, doc_no from ${table} where source_doc_no = ? and id != ?`,
  ).get(value, excludeId ?? -1);
  if (existing) {
    throw new AppError(
      `來源單號「${value}」已存在於單據 ${existing.doc_no}，不可重複建立。`,
      'CONFLICT',
      { source_doc_no: value, existing_id: existing.id, existing_doc_no: existing.doc_no },
    );
  }
}

/**
 * 建立進貨單：單頭、明細、批次全部在同一個交易內完成。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} payload
 * @returns {{ id: number, doc_no: string }}
 */
export function createPurchase(db, payload = {}) {
  const data = payload ?? {};

  return tx(db, () => {
    const items = normalizeItems(db, data.items, { enforceActive: true });
    const importMode = normalizeImportMode(data.import_mode);
    const { taxRate, taxInCost } = applyImportModeRules(
      importMode,
      normalizeTaxRate(data.tax_rate, undefined, importMode),
      normalizeTaxInCost(data.tax_in_cost),
    );
    const memo = normalizeSourceMemo(data);
    const customsDuty = normalizeFee(data.customs_duty_twd, '關稅', 'customs_duty_twd');
    const freight = normalizeFee(data.freight_twd, '運費', 'freight_twd');
    const date = normalizeDate(data.date);

    const supplier = getParty(db, 'supplier', data.supplier_id);
    assertPartyActive(supplier, '供應商'); // 中-1
    assertSourceDocNoUnique(db, 'purchases', data.source_doc_no);

    // Task 8：期間鎖定（同類型＋同對象，issued/paid 皆鎖定）。
    assertPeriodUnlocked(db, 'supplier', supplier.id, date);
    // F1：期間關帳（與對帳單鎖定並存，取較嚴者）。
    assertNotClosed(db, date, '進貨單');

    const totals = computeTotals(items, {
      tax_rate: taxRate,
      tax_in_cost: taxInCost,
      customs_duty_twd: customsDuty,
      freight_twd: freight,
    });

    const invoice = normalizePurchaseInvoice(data);
    assertInvoiceNoUnique(db, 'purchases', 'supplier_invoice_no', invoice.supplier_invoice_no);
    // M2：到期日快照（逐單指定優先，否則依供應商付款條件推算）。
    const dueDate = data.due_date != null && data.due_date !== ''
      ? requireDateStr(data.due_date, '到期日')
      : computeDueDate(termsFromParty(supplier), date);
    const paid = 0;
    const paidAt = null;
    const docNo = nextDocNo(db, 'purchase', date);
    const at = nowIso();

    const result = db.prepare(
      `insert into purchases
         (doc_no, source_doc_no, supplier_id, date, due_date, due_date_estimated,
          import_mode, tax_rate, tax_in_cost,
          subtotal_twd, tax_twd, total_twd, customs_duty_twd, freight_twd,
          total_cost_twd, source_currency, source_amount, source_exchange_rate,
          paid, paid_at, supplier_invoice_no, supplier_invoice_date, note, created_at, updated_at)
       values (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      docNo,
      optionalText(data.source_doc_no),
      supplier.id,
      date,
      dueDate,
      importMode,
      taxRate,
      taxInCost,
      totals.subtotal_twd,
      totals.tax_twd,
      totals.total_twd,
      customsDuty,
      freight,
      totals.total_cost_twd,
      memo.source_currency,
      memo.source_amount,
      memo.source_exchange_rate,
      paid,
      paidAt,
      invoice.supplier_invoice_no,
      invoice.supplier_invoice_date,
      optionalText(data.note),
      at,
      at,
    );

    const id = Number(result.lastInsertRowid);
    insertItemsAndApplyStock(db, id, items, totals.shares);
    // D10：預付供應商或建立時標記已付款 → 建立全額付款紀錄。
    if ((supplier.payment_type === 'prepaid' || supplier.payment_term_type === 'prepaid'
      || data.paid === 1 || data.paid === true) && totals.total_twd > 0) {
      addPayment(db, 'purchase', id, {
        amount_twd: totals.total_twd, paid_date: date,
        method: data.payment_method ?? data.method ?? null,
        check_no: data.check_no, check_due_date: data.check_due_date,
        note: data.payment_note ?? (supplier.payment_type === 'prepaid' ? '預付供應商自動付款' : '建立時已付款'),
      });
    }
    rebuildInventory(db, items.map((item) => item.product_id));
    writeAudit(db, { action: 'create', table: 'purchases', recordId: id, after: getPurchase(db, id), note: anomalyAuditNote(data) });

    return { id, doc_no: docNo };
  });
}

function pickValue(data, key, fallback) {
  return data[key] === undefined ? fallback : data[key];
}

function normalizePaid(value) {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new AppError('「已付款」必須是 0 或 1', 'BAD_REQUEST', { paid: value });
}

/**
 * 把單頭成本條件與明細正規化成固定順序的 JSON 字串，用來比對
 * 「這次更新有沒有動到成本」；keys 固定、明細依原順序，不比物件 key 順序。
 *
 * 日期不影響移動平均成本，不列入成本 shape。
 */
function purchaseCostShape({
  import_mode: importMode,
  tax_rate: taxRate,
  tax_in_cost: taxInCost,
  customs_duty_twd: customsDuty,
  freight_twd: freight,
  items,
}) {
  return JSON.stringify({
    import_mode: importMode,
    tax_rate: taxRate,
    tax_in_cost: taxInCost,
    customs_duty_twd: customsDuty,
    freight_twd: freight,
    items: items.map((item) => [
      item.product_id,
      item.qty,
      item.price_unit,
      item.unit_price_twd,
      item.amount_twd,
    ]),
  });
}

/**
 * 編輯進貨單（部分更新：未提供的欄位沿用原值）。
 *
 * note / paid / paid_at / supplier_id / date 等非成本欄位可直接更新；
 * 成本影響欄位變動時，重建明細並按有效日期重播受影響商品；
 * 若重播會造成歷史銷貨負庫存或改動鎖定期間成本，整筆交易回滾。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {object} payload
 */
export function updatePurchase(db, id, payload = {}) {
  const data = payload ?? {};

  return tx(db, () => {
    const current = getPurchase(db, id);
    const before = current;
    const header = current.header;
    assertExpectedVersion(header, data, '進貨單');

    const merged = {
      supplier_id: pickValue(data, 'supplier_id', header.supplier_id),
      date: pickValue(data, 'date', header.date),
      import_mode: pickValue(data, 'import_mode', header.import_mode),
      source_currency: pickValue(data, 'source_currency', header.source_currency),
      source_amount: pickValue(data, 'source_amount', header.source_amount),
      source_exchange_rate: pickValue(data, 'source_exchange_rate', header.source_exchange_rate),
      tax_rate: pickValue(data, 'tax_rate', header.tax_rate),
      tax_in_cost: pickValue(data, 'tax_in_cost', header.tax_in_cost),
      customs_duty_twd: pickValue(data, 'customs_duty_twd', header.customs_duty_twd),
      freight_twd: pickValue(data, 'freight_twd', header.freight_twd),
      note: pickValue(data, 'note', header.note),
      paid: pickValue(data, 'paid', header.paid),
      supplier_invoice_no: pickValue(data, 'supplier_invoice_no', header.supplier_invoice_no),
      supplier_invoice_date: pickValue(data, 'supplier_invoice_date', header.supplier_invoice_date),
      items: pickValue(
        data,
        'items',
        current.items.map((item) => ({
          product_id: item.product_id,
          qty: item.qty,
          price_unit: item.price_unit,
          unit_price_twd: item.unit_price_twd,
          note: item.note,
        })),
      ),
    };

    const items = normalizeItems(db, merged.items, { allowFractional: data.items === undefined });
    const importMode = normalizeImportMode(merged.import_mode);
    const { taxRate, taxInCost } = applyImportModeRules(
      importMode,
      normalizeTaxRate(merged.tax_rate, header.tax_rate, importMode),
      normalizeTaxInCost(merged.tax_in_cost),
    );
    const memo = normalizeSourceMemo(merged);
    const customsDuty = normalizeFee(merged.customs_duty_twd, '關稅', 'customs_duty_twd');
    const freight = normalizeFee(merged.freight_twd, '運費', 'freight_twd');
    const date = normalizeDate(merged.date);
    const supplier = getParty(db, 'supplier', merged.supplier_id);
    const paid = normalizePaid(merged.paid);
    const invoice = normalizePurchaseInvoice(merged);
    assertInvoiceNoUnique(db, 'purchases', 'supplier_invoice_no', invoice.supplier_invoice_no, id);
    if (supplier.id !== header.supplier_id) {
      assertNoLinkedReturns(db, 'purchase_return', id, '變更供應商');
    }
    assertReturnsWithinItems(db, 'purchase_return', id, items);

    // Task 8：期間鎖定（舊日期永遠檢查；新日期或供應商變動時再檢查一次）。
    assertPeriodUnlocked(db, 'supplier', header.supplier_id, header.date);
    if (
      merged.supplier_id !== header.supplier_id || date !== header.date
    ) {
      assertPeriodUnlocked(db, 'supplier', merged.supplier_id, date);
    }
    // F1：原日期與新日期都在關帳日之後才可編輯。
    assertNotClosed(db, header.date, '進貨單');
    assertNotClosed(db, date, '進貨單');

    const nextCostShape = purchaseCostShape({
      import_mode: importMode,
      tax_rate: taxRate,
      tax_in_cost: taxInCost,
      customs_duty_twd: customsDuty,
      freight_twd: freight,
      items,
    });
    const currentCostShape = purchaseCostShape({
      import_mode: header.import_mode,
      tax_rate: header.tax_rate,
      tax_in_cost: header.tax_in_cost,
      customs_duty_twd: header.customs_duty_twd,
      freight_twd: header.freight_twd,
      items: current.items,
    });
    const costChanged = nextCostShape !== currentCostShape;
    const dateChanged = date !== header.date;
    const inventoryProductIds = [
      ...current.items.map((item) => item.product_id),
      ...items.map((item) => item.product_id),
    ];

    const totals = computeTotals(items, {
      tax_rate: taxRate,
      tax_in_cost: taxInCost,
      customs_duty_twd: customsDuty,
      freight_twd: freight,
    });

    // F2：供應商發票已登錄後鎖定金額相關欄位，僅允許備註、付款與發票欄位更正。
    if (header.supplier_invoice_no) {
      const shapeChanged = costChanged || dateChanged
        || supplier.id !== header.supplier_id
        || totals.total_twd !== Number(header.total_twd)
        || totals.subtotal_twd !== Number(header.subtotal_twd);
      if (shapeChanged) {
        throw new AppError(
          `進貨單 ${header.doc_no} 已登錄供應商發票 ${header.supplier_invoice_no}，不可修改供應商、日期、稅率、明細或金額；如需更正請先清空供應商發票號碼，或以退貨折讓處理。`,
          'CONFLICT',
          { id, supplier_invoice_no: header.supplier_invoice_no },
        );
      }
    }
    assertTotalCoversPaid(db, 'purchase', id, totals.total_twd);
    if (data.paid !== undefined && paid === 0 && hasPayments(db, 'purchase', id)) {
      throw new AppError('此單據已有付款紀錄，請先由管理者刪除付款紀錄，不能直接標記未付款。', 'CONFLICT', { id });
    }
    let paidAt = header.paid_at;
    // M2：到期日逐單修改（未提供沿用快照；空值依目前供應商條件重算）。
    let dueDate = header.due_date ?? null;
    let dueEstimated = Number(header.due_date_estimated ?? 0);
    if (data.due_date !== undefined) {
      dueDate = data.due_date == null || data.due_date === ''
        ? computeDueDate(termsFromParty(supplier), date)
        : (data.due_date === header.due_date
          ? header.due_date : requireDateStr(data.due_date, '到期日'));
      dueEstimated = 0;
    }
    const dueChanged = dueDate !== (header.due_date ?? null);

    db.prepare(
      `update purchases
          set supplier_id = ?, date = ?, due_date = ?, due_date_estimated = ?,
              import_mode = ?, tax_rate = ?,
              tax_in_cost = ?, subtotal_twd = ?, tax_twd = ?, total_twd = ?,
              customs_duty_twd = ?, freight_twd = ?, total_cost_twd = ?,
              source_currency = ?, source_amount = ?, source_exchange_rate = ?,
              paid = ?, paid_at = ?, supplier_invoice_no = ?, supplier_invoice_date = ?,
              note = ?, updated_at = ?
        where id = ?`,
    ).run(
      supplier.id,
      date,
      dueDate,
      dueEstimated,
      importMode,
      taxRate,
      taxInCost,
      totals.subtotal_twd,
      totals.tax_twd,
      totals.total_twd,
      customsDuty,
      freight,
      totals.total_cost_twd,
      memo.source_currency,
      memo.source_amount,
      memo.source_exchange_rate,
      header.paid,
      paidAt,
      invoice.supplier_invoice_no,
      invoice.supplier_invoice_date,
      optionalText(merged.note),
      nextUpdatedAt(header.updated_at),
      id,
    );

    if (costChanged) {
      // 成本影響：替換明細後按有效日期重算受影響商品的庫存與銷貨成本快照。
      db.prepare('delete from purchase_items where purchase_id = ?').run(id);
      insertItemsAndApplyStock(db, id, items, totals.shares);
    } else if (items.length === current.items.length) {
      // 成本未變，但明細備註等非成本欄位仍需保存。
      const updateNote = db.prepare('update purchase_items set note = ? where id = ?');
      for (let i = 0; i < items.length; i++) {
        const nextNote = items[i].note ?? null;
        const prevNote = current.items[i].note ?? null;
        if (nextNote !== prevNote) {
          updateNote.run(nextNote, current.items[i].id);
        }
      }
    }

    if (costChanged || dateChanged) rebuildInventory(db, inventoryProductIds);
    // D10：paid=1 相容路徑 → 補足未付餘額付款紀錄；其餘情況同步快取。
    if (data.paid !== undefined && paid === 1) {
      const balance = totals.total_twd - Number(header.paid_amount_twd ?? 0);
      if (balance > 0) {
        const payDate = data.paid_at ? String(data.paid_at).slice(0, 10) : date;
        addPayment(db, 'purchase', id, {
          amount_twd: balance, paid_date: payDate >= date ? payDate : date,
          method: data.payment_method ?? data.method ?? null,
          check_no: data.check_no, check_due_date: data.check_due_date,
          note: data.payment_note ?? '標記已付款',
        });
      } else syncDocPayment(db, 'purchase', id);
    } else syncDocPayment(db, 'purchase', id);
    const auditNotes = [
      anomalyAuditNote(data),
      dueChanged ? `到期日修改：${header.due_date ?? '（無）'} → ${dueDate}` : null,
    ].filter(Boolean);
    writeAudit(db, {
      action: 'update', table: 'purchases', recordId: id, before, after: getPurchase(db, id),
      note: auditNotes.length ? auditNotes.join('；') : null,
    });
  });
}

/**
 * 刪除進貨單，然後按有效日期重算受影響商品庫存與銷貨成本快照。
 *
 * 把整份單據（單頭 + 明細）寫進 audit_log，刪除進貨單後重播受影響商品；
 * 若歷史銷貨因此失去庫存或需要改動鎖定期間成本，整筆交易回滾。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function deletePurchase(db, id, { attachmentsDir } = {}) {
  let removedAttachmentFiles = [];
  tx(db, () => {
    const before = getPurchase(db, id);
    assertNotClosed(db, before.header.date, '進貨單');

    if (before.header.supplier_invoice_no) {
      throw new AppError(
        `進貨單 ${before.header.doc_no} 已登錄供應商發票 ${before.header.supplier_invoice_no}，不可刪除；如需刪除請先清空供應商發票號碼，或以退貨折讓處理。`,
        'CONFLICT',
        { id, supplier_invoice_no: before.header.supplier_invoice_no },
      );
    }
    assertNoPayments(db, 'purchase', id);
    assertNoLinkedReturns(db, 'purchase_return', id);
    // Task 8：期間鎖定（刪除時檢查單據所在日期）。
    assertPeriodUnlocked(db, 'supplier', before.header.supplier_id, before.header.date);

    const productIds = before.items.map((item) => item.product_id);

    writeAudit(db, {
      action: 'delete',
      table: 'purchases',
      recordId: id,
      before,
      after: null,
    });

    removedAttachmentFiles = deleteAttachmentRowsForDoc(db, 'purchase', id);
    db.prepare('delete from purchases where id = ?').run(id);
    rebuildInventory(db, productIds);
  });
  const cleanup = removeAttachmentFiles(removedAttachmentFiles, { attachmentsDir, db });
  return {
    ok: true,
    ...(cleanup.warning
      ? { warning: cleanup.warning, pending_cleanup: cleanup.pending_cleanup }
      : {}),
  };
}

const PURCHASE_SORT = Object.freeze({
  date: 'p.date',
  doc_no: 'p.doc_no',
  total_cost_twd: 'p.total_cost_twd',
  total_twd: 'p.total_twd',
  paid: 'p.paid',
  updated_at: 'p.updated_at',
  id: 'p.id',
});

function normalizePaidFilter(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value === 1 || value === true || value === '1' || value === 'true' || value === 'paid') return 1;
  if (value === 0 || value === false || value === '0' || value === 'false' || value === 'unpaid') return 0;
  return null;
}

function normalizeSort(sort, dir, whitelist, fallback) {
  const key = typeof sort === 'string' ? sort.trim() : '';
  const col = whitelist[key];
  if (!col) return fallback;
  const direction = String(dir ?? '').toLowerCase() === 'asc' ? 'asc' : 'desc';
  return `${col} ${direction}, p.id desc`;
}

/**
 * 列出進貨單，附供應商名稱與品項數。
 * 日期區間為閉區間；空字串代表不篩選。支援 exact date (date/on)、paid 狀態、排序白名單。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ from?: string, to?: string, date?: string, on?: string, supplier_id?: number|null, q?: string, paid?: number|string|boolean, status?: number|string|boolean, sort?: string, dir?: string }} [opts]
 */
export function listPurchases(db, {
  from = '',
  to = '',
  date = '',
  on = '',
  supplier_id = null,
  q = '',
  paid,
  status,
  sort = '',
  dir = '',
  page,
  page_size,
} = {}) {
  const where = [];
  const params = [];

  const exactDate = [date, on].map((v) => (typeof v === 'string' ? v.trim() : '')).find(Boolean);
  if (exactDate) {
    where.push('p.date = ?');
    params.push(exactDate);
  }

  const start = typeof from === 'string' ? from.trim() : '';
  if (start) {
    where.push('p.date >= ?');
    params.push(start);
  }

  const end = typeof to === 'string' ? to.trim() : '';
  if (end) {
    where.push('p.date <= ?');
    params.push(end);
  }

  if (supplier_id != null) {
    where.push('p.supplier_id = ?');
    params.push(supplier_id);
  }

  // paid/status: explicit `paid` wins when it normalizes to a meaningful filter;
  // empty/invalid `paid` does not shadow `status` (backward-compatible alias).
  const paidVal = normalizePaidFilter(paid);
  const statusVal = normalizePaidFilter(status);
  const paidFilter = paidVal !== null ? paidVal : statusVal;
  if (paidFilter !== null) {
    where.push('p.paid = ?');
    params.push(paidFilter);
  }

  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) {
    const like = likePattern(keyword);
    where.push("(p.doc_no like ? escape '\\' or s.name like ? escape '\\' or p.note like ? escape '\\' or p.supplier_invoice_no like ? escape '\\')");
    params.push(like, like, like, like);
  }

  const orderBy = normalizeSort(sort, dir, PURCHASE_SORT, 'p.date desc, p.id desc');
  const whereSql = where.length ? ` where ${where.join(' and ')}` : '';
  const sql = `select p.*, s.name as supplier_name,
      (select count(*) from purchase_items pi where pi.purchase_id = p.id) as item_count
    from purchases p
    join suppliers s on s.id = p.supplier_id${whereSql}
    order by ${orderBy}`;
  return pagedQuery(db, {
    countSql: `select count(*) as c from purchases p join suppliers s on s.id = p.supplier_id${whereSql}`,
    sql, params, page, pageSize: page_size,
  });
}

/**
 * 取得完整進貨單：單頭 + 明細。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {{ header: object, items: object[] }}
 */
export function getPurchase(db, id) {
  const header = db.prepare(
    `select p.*, s.name as supplier_name
       from purchases p
       join suppliers s on s.id = p.supplier_id
      where p.id = ?`,
  ).get(id);

  if (!header) {
    throw new AppError(`找不到進貨單（id：${id}）`, 'NOT_FOUND', { id });
  }

  const items = db.prepare(
    `select pi.*, pr.name as product_name, pr.spec as product_spec, pr.sku as product_sku, pr.product_type, pr.price_unit as product_price_unit, pr.stock_qty as product_stock_qty
       from purchase_items pi
       join products pr on pr.id = pi.product_id
      where pi.purchase_id = ?
      order by pi.id`,
  ).all(id);

  return { header, items };
}

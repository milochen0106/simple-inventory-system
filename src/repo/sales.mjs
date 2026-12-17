// 銷貨單：建立、查詢與依有效日期重算移動平均成本。
//
// 核心規則（v1.2.0 移動平均法）：
//   amount_twd    = lineAmount(qty, unit_price_twd, price_unit)
//   subtotal      = Σ amount_twd
//   tax_twd       = taxOf(subtotal, tax_rate)
//   total_twd     = subtotal + tax_twd
//   line_cost_twd = halfUp(qtyMilli × 平均成本毫分 ÷ 10^6)（BigInt，彙總至分）
//   cost_twd      = Σ line_cost_twd
//
// 成本以進銷貨有效日期重播計算；補登或更正較早單據時會更新後續銷貨成本。
// 銷貨只扣減庫存數量，不改變移動平均單位成本。
//
// 庫存檢查先合併「同商品多列」的總需求量再比對，不足時整張單不儲存。
import { AppError } from '../errors.mjs';
import { assertItemCount, assertTextLength, MAX_NOTE_LENGTH } from './text-limits.mjs';
import { nextDocNo, nowIso, tx, writeAudit } from '../db.mjs';
import { lineAmount, qtyToMilli, taxOf } from '../../shared/domain.mjs';
import { getProduct, normalizeComponents, priceUnitForType } from './products.mjs';
import { resolveCustomerPrice } from './customer-prices.mjs';
import { getParty } from './parties.mjs';
import { deleteAttachmentRowsForDoc, removeAttachmentFiles } from './attachments.mjs';
import { assertPeriodUnlocked } from './statements.mjs';
import { rebuildInventory } from './inventory.mjs';
import { pagedQuery } from './pagination.mjs';
import { addPayment, assertNoPayments, assertTotalCoversPaid, hasPayments, syncDocPayment } from './payments.mjs';
import { normalizeTaxRate as normalizeTaxRateWhitelist } from './tax-rate.mjs';
import { assertInvoiceNoUnique, normalizeSaleInvoice } from './invoice.mjs';
import { assertNoLinkedReturns, assertReturnsWithinItems } from './returns.mjs';
import { anomalyAuditNote, assertNotClosed } from './controls.mjs';
import {
  assertDateInRange, computeDueDate, requireDateStr, termsFromParty,
} from './payment-terms.mjs';
import { assertExpectedVersion, nextUpdatedAt } from './version.mjs';
import { assertSourceDocNoUnique } from './purchases.mjs';
import {
  assertMoneyBound, assertPartyActive, assertProductActive, assertQtyBound,
  likePattern, MAX_UNIT_PRICE_CENTS, sumMoney,
} from './guards.mjs';

const PRICE_UNITS = new Set(['pcs', 'set']);

// 與 src/db.mjs 的 parseDate 相同規則；該函式未匯出，這裡內嵌一份。
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function optionalText(value) {
  if (value == null || value === '') return null;
  assertTextLength(value, '備註', MAX_NOTE_LENGTH);
  return String(value);
}

/** 訊息中的數量不加千分位，例：「需要 9999 個」而不是「9,999」。 */
function formatQty(n) {
  return n.toLocaleString('zh-TW', {
    maximumFractionDigits: 3,
    useGrouping: false,
  });
}

/** 錯誤訊息中的商品顯示名稱：品名（規格，材質）。 */
function productLabel(product) {
  const extras = [product.spec, product.material].filter(
    (value) => value != null && value !== '',
  );
  return extras.length ? `${product.name}（${extras.join('，')}）` : product.name;
}

/** 驗證日期為真實存在的 YYYY-MM-DD，回傳正規化字串。 */
function normalizeDate(value) {
  const m = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
  if (m) assertDateInRange(value, '銷貨單日期');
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

  return assertDateInRange(`${y}-${mo}-${d}`, '銷貨單日期');
}

function normalizeQty(value, index) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new AppError(
      `第 ${index + 1} 列數量必須大於 0`,
      'BAD_REQUEST',
      { index: index + 1, qty: value },
    );
  }
  assertQtyBound(value, `第 ${index + 1} 列數量`); // 中-5：數量上限
  // L-1：油封 pcs 不可分割、set 以組計，數量一律整數（嚴於 C 組 3 位小數）。
  if (!Number.isInteger(value)) {
    throw new AppError(
      `第 ${index + 1} 列數量必須是整數（pcs 以個計、set 以組計，不可填小數）`,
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
      `第 ${index + 1} 列計價單位「${unit}」不正確，必須是 pcs（零件每個）或 set（套件每組）；100pcs 已移除`,
      'BAD_REQUEST',
      { index: index + 1, price_unit: unit },
    );
  }
  return unit;
}

function normalizeTaxRate(value, existingRate = undefined) {
  return normalizeTaxRateWhitelist(value, { defaultRate: 0.05, existingRate });
}

function normalizePaid(value) {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new AppError('「已付款」必須是 0 或 1', 'BAD_REQUEST', { paid: value });
}

/**
 * 驗證並正規化明細，同時算出每列 amount_twd。
 * Sprint 7：part 明細 qty 為個、set 明細 qty 為組；set 組成快照取
 * 明細臨時調整（item.components）或商品主檔組成。單價未給時依
 * 客戶別價格 → 商品預設售價帶入（SET-9），皆無則報錯要求輸入。
 */
function normalizeItems(db, items, customerId = null, docDate = null, { enforceActive = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new AppError('至少需要一個品項', 'BAD_REQUEST', { items });
  }
  assertItemCount(items);

  return items.map((raw, index) => {
    const item = raw ?? {};
    const qty = normalizeQty(item.qty, index);
    const product = getProduct(db, item.product_id);
    if (enforceActive) assertProductActive(product); // 中-1
    const expectedUnit = priceUnitForType(product.product_type);
    const priceUnit = item.price_unit != null
      ? normalizePriceUnit(item.price_unit, index) : expectedUnit;
    if (priceUnit !== expectedUnit) {
      throw new AppError(
        product.product_type === 'set'
          ? `第 ${index + 1} 列商品「${product.name}」是 set 套件，數量請以「組」計（price_unit=set）`
          : `第 ${index + 1} 列商品「${product.name}」是零件，數量請以「個」計（price_unit=pcs）`,
        'BAD_REQUEST',
        { index: index + 1, product_id: product.id, price_unit: priceUnit },
      );
    }
    let unitPrice = item.unit_price_twd;
    if (unitPrice == null) {
      const resolved = customerId != null
        ? resolveCustomerPrice(db, customerId, product.id, docDate)
        : { price_twd: product.default_sale_price_twd ?? null };
      if (resolved.price_twd == null) {
        throw new AppError(
          `第 ${index + 1} 列商品「${product.name}」未設定客戶別價格或預設售價，請輸入單價`,
          'BAD_REQUEST',
          { index: index + 1, product_id: product.id },
        );
      }
      unitPrice = resolved.price_twd;
    }
    unitPrice = normalizeUnitPrice(unitPrice, index);

    let components = [];
    if (product.product_type === 'set') {
      const source = item.components !== undefined
        ? item.components
        : product.components.map((c) => ({
          component_product_id: c.component_product_id, qty_per_set: c.qty_per_set,
        }));
      components = normalizeComponents(db, source, { setProductId: product.id });
      if (enforceActive) {
        // 中-1：set 組成零件停用亦禁新交易（出貨實際扣該零件庫存）。
        for (const c of components) assertProductActive(getProduct(db, c.component_product_id));
      }
      if (components.length === 0) {
        throw new AppError(
          `第 ${index + 1} 列 set「${product.name}」未定義組成零件，請先於商品主檔維護組成`,
          'BAD_REQUEST',
          { index: index + 1, product_id: product.id },
        );
      }
      // 組成總用量須可精確表示到千分位（庫存精度）。
      for (const c of components) {
        const total = qtyToMilli(qty, '數量') * qtyToMilli(c.qty_per_set, '每組用量');
        if (total % 1000 !== 0) {
          throw new AppError(
            `第 ${index + 1} 列 set 組成總用量超出千分位精度，請調整組數或每組用量`,
            'BAD_REQUEST',
            { index: index + 1, component_product_id: c.component_product_id },
          );
        }
      }
    } else if (item.components?.length) {
      throw new AppError(
        `第 ${index + 1} 列商品「${product.name}」是零件，不可設定 set 組成`,
        'BAD_REQUEST',
        { index: index + 1, product_id: product.id },
      );
    }
    return {
      product_id: product.id,
      product_type: product.product_type,
      qty,
      price_unit: priceUnit,
      unit_price_twd: unitPrice,
      amount_twd: lineAmount(qty, unitPrice, priceUnit),
      components,
      note: optionalText(item.note),
    };
  });
}

/** 明細涉及的庫存商品 id（part 本身＋set 組成零件）。 */
export function saleItemStockProductIds(items) {
  const ids = [];
  for (const item of items) {
    if (item.components?.length) ids.push(...item.components.map((c) => c.component_product_id));
    else ids.push(item.product_id);
  }
  return ids;
}

/**
 * 商品目前可出貨數量（移動平均：直接讀 products.stock_qty）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} productId
 * @returns {{ total: number }}
 */
export function availableStock(db, productId) {
  const row = db.prepare(
    'select stock_qty from products where id = ?',
  ).get(productId);
  if (!row) {
    throw new AppError(`找不到商品（id：${productId}）`, 'NOT_FOUND', { id: productId });
  }
  // 以千分之一整數讀出再轉回數量，與重播時的比較基準一致。
  return { total: qtyToMilli(Number(row.stock_qty), '庫存') / 1000 };
}

/**
 * 寫入明細；庫存與成本快照由 rebuildInventory 依有效日期重算。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} saleId
 * @param {object[]} items 已正規化、含 amount_twd 的明細
 */
function issueItems(db, saleId, items) {
  const insertItem = db.prepare(
    `insert into sale_items
       (sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd, note)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertComponent = db.prepare(
    `insert into sale_item_components
       (sale_item_id, component_product_id, qty_per_set, unit_cost_milli, cost_twd)
     values (?, ?, ?, 0, 0)`,
  );
  for (const item of items) {
    const result = insertItem.run(
      saleId, item.product_id, item.qty, item.price_unit,
      item.unit_price_twd, item.amount_twd, 0, item.note,
    );
    const saleItemId = Number(result.lastInsertRowid);
    for (const c of item.components ?? []) {
      insertComponent.run(saleItemId, c.component_product_id, c.qty_per_set);
    }
  }
}

/**
 * 建立銷貨單：單頭、明細、成本快照與庫存重算在同一個交易內完成。
 *
 * 庫存不足時交易回滾，不會留下半張單，也不會動到庫存。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} payload
 * @returns {{ id: number, doc_no: string }}
 */
export function createSale(db, payload = {}) {
  const data = payload ?? {};

  return tx(db, () => {
    const customer = getParty(db, 'customer', data.customer_id);
    assertPartyActive(customer, '客戶'); // 中-1
    assertSourceDocNoUnique(db, 'sales', data.source_doc_no);
    const date = normalizeDate(data.date);
    const items = normalizeItems(db, data.items, customer.id, date, { enforceActive: true });
    const taxRate = normalizeTaxRate(data.tax_rate);
    // M2：到期日快照（逐單指定優先，否則依客戶付款條件推算；主檔日後變更不回溯）。
    const dueDate = data.due_date != null && data.due_date !== ''
      ? requireDateStr(data.due_date, '到期日')
      : computeDueDate(termsFromParty(customer), date);

    // Task 8：期間鎖定（同類型＋同對象，issued/paid 皆鎖定）。
    assertPeriodUnlocked(db, 'customer', customer.id, date);
    assertNotClosed(db, date, '銷貨單');

    const invoice = normalizeSaleInvoice(data);
    assertInvoiceNoUnique(db, 'sales', 'invoice_no', invoice.invoice_no);
    const subtotal = sumMoney(items.map((item) => item.amount_twd), '銷貨未稅合計');
    const tax = taxOf(subtotal, taxRate);
    const total = sumMoney([subtotal, tax], '銷貨含稅總額');
    const docNo = nextDocNo(db, 'sale', date);
    const at = nowIso();

    // 銷貨一律先記未收款；收款狀態由月結帳單（Task 8）統一更新。
    const result = db.prepare(
      `insert into sales
         (doc_no, source_doc_no, customer_id, date, due_date, due_date_estimated,
          tax_rate, subtotal_twd, tax_twd, total_twd,
          cost_twd, paid, paid_at, invoice_no, invoice_date, invoice_status, note, created_at, updated_at)
       values (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, 0, null, ?, ?, ?, ?, ?, ?)`,
    ).run(
      docNo,
      optionalText(data.source_doc_no),
      customer.id,
      date,
      dueDate,
      taxRate,
      subtotal,
      tax,
      total,
      invoice.invoice_no,
      invoice.invoice_date,
      invoice.invoice_status,
      optionalText(data.note),
      at,
      at,
    );

    const id = Number(result.lastInsertRowid);
    issueItems(db, id, items);
    if ((data.paid === 1 || data.paid === true) && total > 0) {
      addPayment(db, 'sale', id, {
        amount_twd: total, paid_date: date,
        method: data.payment_method ?? data.method ?? null,
        check_no: data.check_no, check_due_date: data.check_due_date,
        note: data.payment_note ?? '建立時已收款',
      });
    }
    rebuildInventory(db, saleItemStockProductIds(items));
    writeAudit(db, { action: 'create', table: 'sales', recordId: id, after: getSale(db, id), note: anomalyAuditNote(data) });

    return { id, doc_no: docNo };
  });
}


/** F2：發票已開立（issued）後鎖定金額相關欄位，僅允許備註與發票作廢標記。 */
function assertIssuedInvoiceEditable(header, { customerId, date, taxRate, invoice, replacement, currentItems }) {
  if (header.invoice_status !== 'issued') return;
  const shape = (i) => [
    i.product_id, i.qty, i.price_unit, i.unit_price_twd, i.note ?? null,
    (i.components ?? []).map((c) => [c.component_product_id, c.qty_per_set]),
  ];
  const itemsChanged = replacement != null
    && JSON.stringify(replacement.map(shape)) !== JSON.stringify(currentItems.map(shape));
  const changed = customerId !== header.customer_id
    || date !== header.date
    || taxRate !== Number(header.tax_rate)
    || itemsChanged
    || invoice.invoice_no !== header.invoice_no
    || (invoice.invoice_date ?? null) !== (header.invoice_date ?? null)
    || (invoice.invoice_status !== 'issued' && invoice.invoice_status !== 'void');
  if (changed) {
    throw new AppError(
      `銷貨單 ${header.doc_no} 發票 ${header.invoice_no} 已開立，不可修改客戶、日期、稅率、明細或發票號碼；請先將發票標記作廢，或以退貨折讓處理。`,
      'CONFLICT',
      { id: header.id, invoice_no: header.invoice_no },
    );
  }
}

function pickValue(data, key, fallback) {
  return data[key] === undefined ? fallback : data[key];
}

/**
 * 編輯銷貨單（部分更新：未提供的欄位沿用原值）。
 *
 * 單頭欄位（note / paid / paid_at / customer_id / date / tax_rate）可改；
 * items 提供時整份明細換掉。
 *
 * 換明細或日期後，受影響商品依有效日期重播；庫存不足或鎖定期間成本變動時整筆回滾。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {object} payload
 */
export function updateSale(db, id, payload = {}) {
  const data = payload ?? {};

  return tx(db, () => {
    const current = getSale(db, id);
    const before = current;
    const { header } = current;
    assertExpectedVersion(header, data, '銷貨單');

    const date = normalizeDate(pickValue(data, 'date', header.date));
    const taxRate = normalizeTaxRate(pickValue(data, 'tax_rate', header.tax_rate), header.tax_rate);
    const customer = getParty(
      db,
      'customer',
      pickValue(data, 'customer_id', header.customer_id),
    );

    // Task 8：期間鎖定（同類型＋同對象，issued/paid 皆鎖定）。
    assertPeriodUnlocked(db, 'customer', header.customer_id, header.date);
    if (customer.id !== header.customer_id || date !== header.date) {
      assertPeriodUnlocked(db, 'customer', customer.id, date);
    }
    assertNotClosed(db, header.date, '銷貨單');
    assertNotClosed(db, date, '銷貨單');

    const paid = normalizePaid(pickValue(data, 'paid', header.paid));
    const note = optionalText(pickValue(data, 'note', header.note));
    const invoice = normalizeSaleInvoice({
      invoice_no: pickValue(data, 'invoice_no', header.invoice_no),
      invoice_date: pickValue(data, 'invoice_date', header.invoice_date),
      // 只填號碼未給狀態時由號碼推定 issued；給狀態才沿用／變更狀態。
      invoice_status: data.invoice_status !== undefined
        ? data.invoice_status
        : (data.invoice_no !== undefined ? undefined : header.invoice_status),
    });
    assertInvoiceNoUnique(db, 'sales', 'invoice_no', invoice.invoice_no, id);
    if (customer.id !== header.customer_id) {
      assertNoLinkedReturns(db, 'sales_return', id, '變更客戶');
    }

    if (data.paid !== undefined && paid === 0 && hasPayments(db, 'sale', id)) {
      throw new AppError('此單據已有付款紀錄，請先由管理者刪除付款紀錄，不能直接標記未收款。', 'CONFLICT', { id });
    }
    let paidAt = header.paid_at;

    const itemsProvided = data.items !== undefined;
    const replacement = itemsProvided ? normalizeItems(db, data.items, customer.id, date) : null;
    if (itemsProvided) assertReturnsWithinItems(db, 'sales_return', id, replacement);
    assertIssuedInvoiceEditable(header, {
      customerId: customer.id, date, taxRate, invoice, replacement, currentItems: current.items,
    });

    let subtotal = Number(header.subtotal_twd);
    let tax = Number(header.tax_twd);
    let total = Number(header.total_twd);
    let cost = Number(header.cost_twd);

    if (itemsProvided) {
      const items = replacement;
      db.prepare('delete from sale_items where sale_id = ?').run(id);
      issueItems(db, id, items);

      subtotal = sumMoney(items.map((item) => item.amount_twd), '銷貨未稅合計');
      tax = taxOf(subtotal, taxRate);
      total = sumMoney([subtotal, tax], '銷貨含稅總額');
    } else if (taxRate !== Number(header.tax_rate)) {
      // 明細與成本快照不動，只依現有明細重算金額。
      const row = db.prepare(
        'select coalesce(sum(amount_twd), 0) as subtotal from sale_items where sale_id = ?',
      ).get(id);
      subtotal = Number(row.subtotal);
      tax = taxOf(subtotal, taxRate);
      total = subtotal + tax;
    }

    assertTotalCoversPaid(db, 'sale', id, total);
    // M2：到期日逐單修改（未提供沿用快照；提供空值依目前客戶條件重算）。
    // 客戶或單據日變更且未指定 due_date 時不自動重算（快照原則），須逐單改。
    let dueDate = header.due_date ?? null;
    let dueEstimated = Number(header.due_date_estimated ?? 0);
    if (data.due_date !== undefined) {
      dueDate = data.due_date == null || data.due_date === ''
        ? computeDueDate(termsFromParty(customer), date)
        : (data.due_date === header.due_date
          ? header.due_date : requireDateStr(data.due_date, '到期日'));
      dueEstimated = 0;
    }
    const dueChanged = dueDate !== (header.due_date ?? null);
    db.prepare(
`update sales
          set customer_id = ?, date = ?, due_date = ?, due_date_estimated = ?,
              tax_rate = ?, subtotal_twd = ?,
              tax_twd = ?, total_twd = ?, cost_twd = ?, paid = ?, paid_at = ?,
              invoice_no = ?, invoice_date = ?, invoice_status = ?,
              note = ?, updated_at = ?
        where id = ?`,
    ).run(
      customer.id,
      date,
      dueDate,
      dueEstimated,
      taxRate,
      subtotal,
      tax,
      total,
      cost,
      header.paid,
      paidAt,
      invoice.invoice_no,
      invoice.invoice_date,
      invoice.invoice_status,
      note,
      nextUpdatedAt(header.updated_at),
      id,
    );

    if (data.paid !== undefined && paid === 1) {
      const balance = total - Number(header.paid_amount_twd ?? 0);
      if (balance > 0) {
        const payDate = data.paid_at ? String(data.paid_at).slice(0, 10) : date;
        addPayment(db, 'sale', id, {
          amount_twd: balance, paid_date: payDate >= date ? payDate : date,
          method: data.payment_method ?? data.method ?? null,
          check_no: data.check_no, check_due_date: data.check_due_date,
          note: data.payment_note ?? '標記已收款',
        });
      } else syncDocPayment(db, 'sale', id);
    } else syncDocPayment(db, 'sale', id);
    if (itemsProvided || date !== header.date) {
      rebuildInventory(db, [
        ...saleItemStockProductIds(current.items),
        ...saleItemStockProductIds(replacement ?? current.items),
      ]);
    }
    const auditNotes = [
      anomalyAuditNote(data),
      dueChanged ? `到期日修改：${header.due_date ?? '（無）'} → ${dueDate}` : null,
    ].filter(Boolean);
    writeAudit(db, {
      action: 'update', table: 'sales', recordId: id, before, after: getSale(db, id),
      note: auditNotes.length ? auditNotes.join('；') : null,
    });
  });
}

/**
 * 刪除銷貨單並按有效日期重算受影響商品。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 */
export function deleteSale(db, id, { attachmentsDir } = {}) {
  let removedAttachmentFiles = [];
  tx(db, () => {
    const before = getSale(db, id);
    assertNotClosed(db, before.header.date, '銷貨單');

    // L7：有發票號碼（含已作廢）的銷貨單不可刪除，保留號碼連續性稽核軌跡。
    if (before.header.invoice_no) {
      const statusLabel = before.header.invoice_status === 'void' ? '已作廢' : '已開立';
      throw new AppError(
        `銷貨單 ${before.header.doc_no} 發票 ${before.header.invoice_no}（${statusLabel}）已有發票號碼，不可刪除；請保留單據，或以退貨折讓處理。`,
        'CONFLICT',
        { id, invoice_no: before.header.invoice_no, invoice_status: before.header.invoice_status },
      );
    }
    assertNoPayments(db, 'sale', id);
    assertNoLinkedReturns(db, 'sales_return', id);
    // Task 8：期間鎖定（刪除時檢查單據所在日期）。
    assertPeriodUnlocked(db, 'customer', before.header.customer_id, before.header.date);

    const productIds = saleItemStockProductIds(before.items);

    writeAudit(db, {
      action: 'delete',
      table: 'sales',
      recordId: id,
      before,
      after: null,
    });

    removedAttachmentFiles = deleteAttachmentRowsForDoc(db, 'sale', id);
    db.prepare('delete from sales where id = ?').run(id);
    rebuildInventory(db, productIds);
  });
  // F5：交易提交後才刪附件實體檔（紀錄已同交易刪除並留稽核）。
  const cleanup = removeAttachmentFiles(removedAttachmentFiles, { attachmentsDir, db });
  return {
    ok: true,
    ...(cleanup.warning
      ? { warning: cleanup.warning, pending_cleanup: cleanup.pending_cleanup }
      : {}),
  };
}

const SALE_SORT = Object.freeze({
  date: 's.date',
  doc_no: 's.doc_no',
  total_twd: 's.total_twd',
  cost_twd: 's.cost_twd',
  paid: 's.paid',
  updated_at: 's.updated_at',
  id: 's.id',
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
  return `${col} ${direction}, s.id desc`;
}

/**
 * 列出銷貨單，附客戶名稱與品項數。
 * 日期區間為閉區間；空字串代表不篩選。支援 exact date (date/on)、paid 狀態、排序白名單。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ from?: string, to?: string, date?: string, on?: string, customer_id?: number|null, q?: string, paid?: number|string|boolean, status?: number|string|boolean, sort?: string, dir?: string }} [opts]
 */
export function listSales(db, {
  from = '',
  to = '',
  date = '',
  on = '',
  customer_id = null,
  q = '',
  paid,
  status,
  invoice_status = '',
  sort = '',
  dir = '',
  page,
  page_size,
} = {}) {
  const where = [];
  const params = [];

  const exactDate = [date, on].map((v) => (typeof v === 'string' ? v.trim() : '')).find(Boolean);
  if (exactDate) {
    where.push('s.date = ?');
    params.push(exactDate);
  }

  const start = typeof from === 'string' ? from.trim() : '';
  if (start) {
    where.push('s.date >= ?');
    params.push(start);
  }

  const end = typeof to === 'string' ? to.trim() : '';
  if (end) {
    where.push('s.date <= ?');
    params.push(end);
  }

  if (customer_id != null) {
    where.push('s.customer_id = ?');
    params.push(customer_id);
  }

  // paid/status: explicit `paid` wins when it normalizes to a meaningful filter;
  // empty/invalid `paid` does not shadow `status` (backward-compatible alias).
  const paidVal = normalizePaidFilter(paid);
  const statusVal = normalizePaidFilter(status);
  const paidFilter = paidVal !== null ? paidVal : statusVal;
  if (paidFilter !== null) {
    where.push('s.paid = ?');
    params.push(paidFilter);
  }

  const invoiceStatus = typeof invoice_status === 'string' ? invoice_status.trim() : '';
  if (invoiceStatus) {
    if (!['not_issued', 'issued', 'void'].includes(invoiceStatus)) {
      throw new AppError(
        `發票狀態「${invoice_status}」不正確，必須是 not_issued、issued 或 void。`,
        'BAD_REQUEST',
        { invoice_status },
      );
    }
    where.push('s.invoice_status = ?');
    params.push(invoiceStatus);
  }

  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) {
    const like = likePattern(keyword);
    where.push("(s.doc_no like ? escape '\\' or c.name like ? escape '\\' or s.note like ? escape '\\' or s.invoice_no like ? escape '\\')");
    params.push(like, like, like, like);
  }

  const orderBy = normalizeSort(sort, dir, SALE_SORT, 's.date desc, s.id desc');
  const whereSql = where.length ? ` where ${where.join(' and ')}` : '';
  const sql = `select s.*, c.name as customer_name,
      (select count(*) from sale_items si where si.sale_id = s.id) as item_count
    from sales s
    join customers c on c.id = s.customer_id${whereSql}
    order by ${orderBy}`;
  return pagedQuery(db, {
    countSql: `select count(*) as c from sales s join customers c on c.id = s.customer_id${whereSql}`,
    sql, params, page, pageSize: page_size,
  });
}

/**
 * 取得完整銷貨單：單頭 + 明細。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {{ header: object, items: object[] }}
 */
export function getSale(db, id) {
  const header = db.prepare(
    `select s.*, c.name as customer_name
       from sales s
       join customers c on c.id = s.customer_id
      where s.id = ?`,
  ).get(id);

  if (!header) {
    throw new AppError(`找不到銷貨單（id：${id}）`, 'NOT_FOUND', { id });
  }

  const items = db.prepare(
    `select si.*, p.name as product_name, p.spec as product_spec, p.sku as product_sku,
            p.product_type, p.price_unit as product_price_unit, p.stock_qty as product_stock_qty
       from sale_items si
       join products p on p.id = si.product_id
      where si.sale_id = ?
      order by si.id`,
  ).all(id).map((item) => ({
    ...item,
    components: db.prepare(`
      select sic.*, cp.name as component_name, cp.spec as component_spec, cp.sku as component_sku,
             cp.stock_qty as component_stock_qty
        from sale_item_components sic
        join products cp on cp.id = sic.component_product_id
       where sic.sale_item_id = ? order by sic.id
    `).all(item.id),
  }));

  return { header, items };
}

// Sprint 9 內控：L1 異常單據警示偵測＋F1 期間關帳。
//
// 設計分工（刻意如此，勿任意合併）：
//  - 異常攔截在 HTTP 路由層呼叫 assertAnomaliesConfirmed（回 409
//    ANOMALY_CONFIRM_REQUIRED 附清單，帶 anomaly_note 重送放行）。
//    repo 內部路徑（CSV 匯入、退貨沖抵、對帳單結清、示範資料）不經異常
//    攔截，避免批次匯入歷史單據被逐筆警示卡住；異常備註由路由傳入
//    payload.anomaly_note / payload.anomalies，repo 建立/編輯時寫入同一
//    交易的稽核 note。
//  - 期間關帳在 repo 層 assertNotClosed 全面把關（含 CSV 匯入與內部
//    收付款），關帳狀態存 settings.period_closed_through，免 schema 遷移。
import { AppError } from '../errors.mjs';
import { tx, writeAudit } from '../db.mjs';
import {
  fmtUnitCost, lineAmount, mulDivHalfUp, periodFor, qtyToMilli, taxOf,
} from '../../shared/domain.mjs';
import { assertDateInRange, todayTaipei, validDateStr } from './payment-terms.mjs';
import { assertTextLength, MAX_NOTE_LENGTH } from './text-limits.mjs';

export { todayTaipei };

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const PERIOD_CLOSE_KEY = 'period_closed_through';

const validDate = validDateStr;

function requireDate(value, label) {
  const date = validDate(value);
  if (!date) {
    throw new AppError(`${label}「${value}」格式不正確，應為 YYYY-MM-DD。`, 'BAD_REQUEST', { date: value });
  }
  return assertDateInRange(date, label);
}

// ───────────────────────── F1 期間關帳 ─────────────────────────

/** 目前關帳狀態：{ closed_through: 'YYYY-MM-DD' | null }。 */
export function getPeriodClose(db) {
  const row = db.prepare('select value from settings where key = ?').get(PERIOD_CLOSE_KEY);
  const through = row ? validDate(row.value) : null;
  return { closed_through: through };
}

/**
 * 關帳日（含）以前的單據日期一律擋下，訊息明示關帳日。
 * @param {string} label 單據名稱（例：進貨單、收款）
 */
export function assertNotClosed(db, date, label = '單據') {
  const { closed_through: through } = getPeriodClose(db);
  if (through && typeof date === 'string' && date <= through) {
    throw new AppError(
      `${label}日期 ${date} 已在關帳期間內（關帳至 ${through}，含當日），不可建立、編輯或刪除；`
      + '如需更正，請管理者先於設定頁解鎖並註明原因。',
      'PERIOD_CLOSED',
      { code: 'PERIOD_CLOSED', closed_through: through, date },
    );
  }
}

/** 上個月結期末（25 日）：本月結期起日的前一日。 */
export function defaultCloseThrough(today = todayTaipei()) {
  const { start } = periodFor(today);
  const prev = new Date(Date.UTC(
    Number(start.slice(0, 4)), Number(start.slice(5, 7)) - 1, Number(start.slice(8, 10)) - 1,
  ));
  return prev.toISOString().slice(0, 10);
}

/**
 * 關帳至指定日（限 admin 由路由把關）。已關帳時只能往後延，
 * 往前縮（等同部分解鎖）必須先解鎖並註明原因。稽核留痕。
 */
export function closePeriod(db, { through, note, confirm_future = false, today = todayTaipei() } = {}) {
  assertTextLength(note, '關帳備註', MAX_NOTE_LENGTH);
  const date = requireDate(through, '關帳日期');
  if (date > today && !(confirm_future === true || confirm_future === 1)) {
    throw new AppError(
      `關帳日期 ${date} 晚於今天 ${today}（未來日期）：關帳後 ${date}（含）以前`
      + '單據將不可建立、編輯或刪除，未來單據亦會被擋。請確認後再關帳。',
      'CONFLICT',
      { code: 'PERIOD_CLOSE_FUTURE_CONFIRM_REQUIRED', through: date, today },
    );
  }
  return tx(db, () => {
    const current = getPeriodClose(db).closed_through;
    if (current && date < current) {
      throw new AppError(
        `目前已關帳至 ${current}，不可直接改為較早的 ${date}；請先解鎖並註明原因後再重新關帳。`,
        'CONFLICT',
        { closed_through: current, through: date },
      );
    }
    db.prepare(
      'insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
    ).run(PERIOD_CLOSE_KEY, date);
    writeAudit(db, {
      action: 'close',
      table: 'settings',
      before: { period_closed_through: current },
      after: { period_closed_through: date },
      note: `期間關帳至 ${date}${date > today ? '（未來日期，已確認）' : ''}`
        + `${note && String(note).trim() ? `；備註：${String(note).trim()}` : ''}`,
    });
    return { closed_through: date, previous_closed_through: current };
  });
}

/** 解鎖（限 admin 由路由把關），原因必填，稽核留痕。 */
export function reopenPeriod(db, { reason } = {}) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  assertTextLength(text, '解鎖原因', MAX_NOTE_LENGTH);
  if (!text) {
    throw new AppError('解鎖必須填寫原因。', 'BAD_REQUEST', { reason });
  }
  return tx(db, () => {
    const current = getPeriodClose(db).closed_through;
    if (!current) {
      throw new AppError('目前未關帳，無需解鎖。', 'CONFLICT', { closed_through: null });
    }
    db.prepare('delete from settings where key = ?').run(PERIOD_CLOSE_KEY);
    writeAudit(db, {
      action: 'reopen',
      table: 'settings',
      before: { period_closed_through: current },
      after: { period_closed_through: null },
      note: `期間解鎖（原關帳至 ${current}）；原因：${text}`,
    });
    return { closed_through: null, previous_closed_through: current };
  });
}

// ───────────────────────── L1 異常偵測 ─────────────────────────

function dateAnomalies(date, label, today) {
  const valid = validDate(date);
  if (!valid) return []; // 格式錯誤交由 repo 原有驗證回 400，不在此攔截
  const out = [];
  if (valid > today) {
    out.push({
      code: 'FUTURE_DATE',
      label: '未來日期',
      message: `${label}日期 ${valid} 晚於今天 ${today}`,
      date: valid,
    });
  } else if (valid < periodFor(today).start) {
    out.push({
      code: 'BACKDATED',
      label: '補登舊單',
      message: `${label}日期 ${valid} 早於本月結期起日 ${periodFor(today).start}（補登舊期單據會改寫後續成本）`,
      date: valid,
      period_start: periodFor(today).start,
    });
  }
  return out;
}

function productRow(db, productId) {
  if (!Number.isInteger(Number(productId))) return null;
  return db.prepare(
    'select id, name, product_type, avg_cost_milli, default_sale_price_twd from products where id = ?',
  ).get(Number(productId)) ?? null;
}

/** set 組成本（毫分/組）：Σ 每組用量 × 零件平均成本（毫分），half-up 至毫分。組成取明細指定或主檔。 */
function setCostMilli(db, item, product) {
  let components = Array.isArray(item.components) && item.components.length
    ? item.components.map((c) => ({
      component_product_id: Number(c.component_product_id ?? c.product_id),
      qty_per_set: Number(c.qty_per_set ?? c.qty),
    }))
    : db.prepare(
      'select component_product_id, qty_per_set from set_components where set_product_id = ?',
    ).all(product.id).map((c) => ({
      component_product_id: Number(c.component_product_id),
      qty_per_set: Number(c.qty_per_set),
    }));
  let totalMilliCost = 0; // 每組用量千分位 × 毫分（除以 1000 得毫分/組）
  for (const c of components) {
    const comp = productRow(db, c.component_product_id);
    if (!comp || !Number.isFinite(c.qty_per_set)) continue;
    totalMilliCost += qtyToMilli(c.qty_per_set, '每組用量') * Number(comp.avg_cost_milli ?? 0);
  }
  return mulDivHalfUp(totalMilliCost, 1, 1000);
}

/** 銷貨明細有效單價：明細指定 → 客戶別價格 → 預設售價（與 sales.normalizeItems 同序）。 */
function effectiveSalePrice(db, item, product, customerId, docDate = null) {
  if (item.unit_price_twd != null) return item.unit_price_twd;
  if (customerId != null) {
    // F4：依單據日期取生效中最新客戶別價（未給日期以今天為準）。
    const asOf = validDate(docDate) ?? todayTaipei();
    const row = db.prepare(`
      select price_twd from customer_prices
       where customer_id = ? and product_id = ? and effective_from <= ?
       order by effective_from desc, id desc limit 1`).get(Number(customerId), product.id, asOf);
    if (row) return Number(row.price_twd);
  }
  return product.default_sale_price_twd ?? null;
}

function saleAnomalies(db, payload) {
  const out = [];
  const items = Array.isArray(payload.items) ? payload.items : [];
  let subtotal = 0;
  let subtotalKnown = items.length > 0;
  items.forEach((raw, index) => {
    const item = raw ?? {};
    const product = productRow(db, item.product_id);
    if (!product) { subtotalKnown = false; return; }
    const price = effectiveSalePrice(db, item, product, payload.customer_id, payload.date);
    if (typeof price !== 'number' || !Number.isFinite(price)) { subtotalKnown = false; return; }
    const qty = typeof item.qty === 'number' && Number.isFinite(item.qty) ? item.qty : null;
    if (qty != null && qty > 0) {
      try { subtotal += lineAmount(qty, price, item.price_unit ?? (product.product_type === 'set' ? 'set' : 'pcs')); }
      catch { subtotalKnown = false; }
    } else subtotalKnown = false;
    if (price === 0) {
      out.push({
        code: 'ZERO_AMOUNT_SALE',
        label: '0 元銷貨',
        message: `第 ${index + 1} 列商品「${product.name}」單價為 0 元`,
        index: index + 1,
        product_id: product.id,
      });
    }
    const costMilli = product.product_type === 'set'
      ? setCostMilli(db, item, product)
      : Number(product.avg_cost_milli ?? 0);
    // 單價（分）換毫分精確比較：低價品成本 30.4 分、售價 30 分也會觸發。
    if (costMilli > 0 && price * 1000 < costMilli) {
      out.push({
        code: 'BELOW_COST',
        label: '低於成本',
        message: `第 ${index + 1} 列商品「${product.name}」單價 NT$${(price / 100).toFixed(2)} 低於${product.product_type === 'set' ? '組成本' : '平均成本'} NT$${fmtUnitCost(costMilli)}`,
        index: index + 1,
        product_id: product.id,
        unit_price_twd: price,
        cost_milli: costMilli,
      });
    }
  });
  if (subtotalKnown && subtotal === 0 && !out.some((a) => a.code === 'ZERO_AMOUNT_SALE')) {
    out.push({
      code: 'ZERO_AMOUNT_SALE',
      label: '0 元銷貨',
      message: '銷貨明細金額合計為 0 元',
    });
  }
  return out;
}

/** 本單含稅金額推估（信用檢查用）；明細價格無法確定時回 null（交由 repo 驗證）。 */
export function estimateSaleTotal(db, payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  if (items.length === 0) return null;
  let subtotal = 0;
  for (const raw of items) {
    const item = raw ?? {};
    const product = productRow(db, item.product_id);
    if (!product) return null;
    const price = effectiveSalePrice(db, item, product, payload.customer_id, payload.date);
    if (typeof price !== 'number' || !Number.isFinite(price)) return null;
    const qty = typeof item.qty === 'number' && Number.isFinite(item.qty) ? item.qty : null;
    if (qty == null || qty <= 0) return null;
    try {
      subtotal += lineAmount(qty, price, item.price_unit ?? (product.product_type === 'set' ? 'set' : 'pcs'));
    } catch { return null; }
  }
  const taxRate = typeof payload.tax_rate === 'number' ? payload.tax_rate : 0.05;
  return subtotal + taxOf(subtotal, taxRate);
}

/**
 * M3 信用額度／逾期警示偵測（不丟錯）。
 * 觸發：未收餘額（不含本單）＋本單含稅 > 額度（額度 0/NULL 不設限），
 * 或已有逾期未收（due_date < 今天且餘額 > 0，不含本單）。
 * 本單建立時即全額收款（paid）者，本單不計入額度占用。
 */
export function detectCreditWarnings(db, payload = {}, { today = todayTaipei(), excludeSaleId = null } = {}) {
  const customerId = Number(payload?.customer_id);
  if (!Number.isInteger(customerId) || customerId <= 0) return [];
  const customer = db.prepare(
    'select id, name, credit_limit_twd from customers where id = ?',
  ).get(customerId);
  if (!customer) return [];
  const rows = db.prepare(`
    select id, due_date, (total_twd - paid_amount_twd) as balance
      from sales where customer_id = ? and total_twd - paid_amount_twd > 0`).all(customerId)
    .filter((row) => excludeSaleId == null || Number(row.id) !== Number(excludeSaleId));
  const unpaid = rows.reduce((sum, row) => sum + Number(row.balance), 0);
  const overdueRows = rows.filter((row) => row.due_date && row.due_date < today);
  const overdue = overdueRows.reduce((sum, row) => sum + Number(row.balance), 0);
  // N-1：未兌現支票為應收票據曝險，信用檢查以應收帳款＋應收票據合計
  // （總曝險）計；逾期未兌現另行警示。編輯本單時排除本單票據避免重複計。
  const notesRow = db.prepare(`
    select coalesce(sum(p.amount_twd), 0) as notes_twd,
           coalesce(sum(case when p.check_due_date is not null and p.check_due_date < ?
                             then p.amount_twd else 0 end), 0) as notes_overdue_twd,
           coalesce(sum(case when p.check_due_date is not null and p.check_due_date < ?
                             then 1 else 0 end), 0) as notes_overdue_count
      from payments p
      join sales d on d.id = p.doc_id
     where p.doc_type = 'sale' and d.customer_id = ?
       and p.method = 'check' and p.check_cleared = 0 and p.check_bounced = 0
       ${excludeSaleId == null ? '' : 'and p.doc_id != ?'}`).get(
    today, today, customerId, ...(excludeSaleId == null ? [] : [excludeSaleId]),
  );
  const notesReceivable = Number(notesRow.notes_twd ?? 0);
  const overdueNotes = Number(notesRow.notes_overdue_twd ?? 0);
  const overdueNotesCount = Number(notesRow.notes_overdue_count ?? 0);
  const exposure = unpaid + notesReceivable;
  const out = [];
  const limit = customer.credit_limit_twd == null ? 0 : Number(customer.credit_limit_twd);
  const thisTotal = estimateSaleTotal(db, payload);
  const paidImmediately = payload.paid === 1 || payload.paid === true;
  if (limit > 0 && thisTotal != null && !paidImmediately && exposure + thisTotal > limit) {
    out.push({
      code: 'CREDIT_LIMIT_EXCEEDED',
      label: '超過信用額度',
      message: `客戶「${customer.name}」信用額度 ${limit} 分，目前應收帳款 ${unpaid} 分`
        + `＋應收票據（未兌現）${notesReceivable} 分，總曝險 ${exposure} 分，`
        + `本單含稅 ${thisTotal} 分，合計 ${exposure + thisTotal} 分，超出 ${exposure + thisTotal - limit} 分`,
      customer_id: customer.id,
      credit_limit_twd: limit,
      unpaid_twd: unpaid,
      notes_receivable_twd: notesReceivable,
      exposure_twd: exposure,
      this_total_twd: thisTotal,
      projected_twd: exposure + thisTotal,
      excess_twd: exposure + thisTotal - limit,
      overdue_twd: overdue,
      overdue_notes_twd: overdueNotes,
    });
  }
  if (overdue > 0 || overdueNotes > 0) {
    const parts = [];
    if (overdue > 0) parts.push(`逾期未收 ${overdue} 分（${overdueRows.length} 張單據到期未收清）`);
    if (overdueNotes > 0) parts.push(`逾期未兌現支票 ${overdueNotes} 分（${overdueNotesCount} 張）`);
    out.push({
      code: 'OVERDUE_UNPAID',
      label: '已有逾期未收',
      message: `客戶「${customer.name}」已有${parts.join('、')}`,
      customer_id: customer.id,
      credit_limit_twd: limit > 0 ? limit : null,
      unpaid_twd: unpaid,
      notes_receivable_twd: notesReceivable,
      exposure_twd: exposure,
      this_total_twd: thisTotal,
      overdue_twd: overdue,
      overdue_count: overdueRows.length,
      overdue_notes_twd: overdueNotes,
      overdue_notes_count: overdueNotesCount,
    });
  }
  return out;
}

function confirmationNote(payload) {
  const anomaly = typeof payload?.anomaly_note === 'string' ? payload.anomaly_note.trim() : '';
  const credit = typeof payload?.credit_note === 'string' ? payload.credit_note.trim() : '';
  assertTextLength(anomaly, '異常確認備註', MAX_NOTE_LENGTH);
  assertTextLength(credit, '信用警示確認備註', MAX_NOTE_LENGTH);
  return anomaly || credit;
}

/**
 * 銷貨建立／編輯合併確認：異常（L1）＋信用/逾期（M3）一次攔截，
 * 備註必填、填寫後放行（不硬擋）；回傳 { anomalies, credit_warnings } 供稽核。
 */
export function assertSaleConfirmed(db, payload = {}, opts = {}) {
  const anomalies = detectAnomalies(db, 'sale', payload, opts);
  const creditWarnings = detectCreditWarnings(db, payload, opts);
  if (anomalies.length === 0 && creditWarnings.length === 0) {
    return { anomalies, credit_warnings: creditWarnings };
  }
  if (!confirmationNote(payload)) {
    const labels = [...anomalies, ...creditWarnings].map((a) => a.label).join('、');
    const code = anomalies.length === 0
      ? 'CREDIT_CONFIRM_REQUIRED' : 'ANOMALY_CONFIRM_REQUIRED';
    throw new AppError(
      `偵測到需確認事項（${labels}），請確認並填寫備註後再送出。`,
      code,
      { code, anomalies, credit_warnings: creditWarnings },
    );
  }
  return { anomalies, credit_warnings: creditWarnings };
}

function missingMethodAnomaly(payload, label) {
  const method = payload.method ?? payload.payment_method;
  if (method != null && String(method).trim() !== '') return [];
  return [{
    code: 'MISSING_PAYMENT_METHOD',
    label: '收付款無方式',
    message: `${label}未填付款方式（現金／匯款／支票等）`,
  }];
}

/**
 * 偵測異常（不丟錯）。kind: purchase | sale | return | adjustment | payment。
 * payload 為路由收到的建立/編輯內容（編輯時呼叫端先與原單合併）。
 * payment 需帶 effective paid_date（呼叫端補 doc 日期）與 method。
 */
export function detectAnomalies(db, kind, payload = {}, { today = todayTaipei() } = {}) {
  const data = payload ?? {};
  switch (kind) {
    case 'purchase': {
      const out = dateAnomalies(data.date, '進貨單', today);
      // B-14：0 元進貨比照 0 元銷貨警示。
      (Array.isArray(data.items) ? data.items : []).forEach((raw, index) => {
        const item = raw ?? {};
        if (item.unit_price_twd === 0) {
          const product = productRow(db, item.product_id);
          out.push({
            code: 'ZERO_AMOUNT_PURCHASE',
            label: '0 元進貨',
            message: `第 ${index + 1} 列商品「${product?.name ?? item.product_id}」進貨單價為 0 元`,
            index: index + 1,
            product_id: product?.id ?? item.product_id,
          });
        }
      });
      const importMode = data.import_mode ?? 'overseas';
      if (importMode === 'local' && Number(data.customs_duty_twd ?? 0) > 0) {
        out.push({
          code: 'LOCAL_CUSTOMS_DUTY',
          label: '本土進貨填關稅',
          message: `本土進貨不應有關稅，卻填了 ${Number(data.customs_duty_twd)} 分`,
          customs_duty_twd: Number(data.customs_duty_twd),
        });
      }
      if ((data.paid === 1 || data.paid === true)) out.push(...missingMethodAnomaly(data, '進貨付款'));
      return out;
    }
    case 'sale': {
      const out = [...dateAnomalies(data.date, '銷貨單', today), ...saleAnomalies(db, data)];
      if ((data.paid === 1 || data.paid === true)) out.push(...missingMethodAnomaly(data, '銷貨收款'));
      return out;
    }
    case 'return': {
      const out = dateAnomalies(data.date, '退貨單', today);
      // 無原單退貨一律警示確認（備註必填、稽核留痕）；歷史量/價上限與
      // admin 超限規則在 repo 層 assertNoOriginalReturnAllowed 把關。
      if (data.original_doc_id == null || data.original_doc_id === '') {
        out.push({
          code: 'NO_ORIGINAL_RETURN',
          label: '無原單退貨',
          message: '退貨未連結原單據，無法自動核對可退數量與單價；'
            + '數量與單價不得超過與該對象的歷史交易上限，超限僅管理者可建立',
        });
      }
      return out;
    }
    case 'adjustment':
      return dateAnomalies(data.date, '庫存調整單', today);
    case 'payment':
      return [
        ...dateAnomalies(data.paid_date, '收付款', today),
        ...missingMethodAnomaly(data, '收付款'),
      ];
    default:
      return [];
  }
}

/**
 * 異常確認把關：有異常且 anomaly_note 空白 → 409 ANOMALY_CONFIRM_REQUIRED
 * 附異常清單；備註非空放行並回傳異常清單供稽核。無異常回空陣列。
 */
export function assertAnomaliesConfirmed(db, kind, payload = {}, opts = {}) {
  const anomalies = detectAnomalies(db, kind, payload, opts);
  if (anomalies.length === 0) return anomalies;
  const note = confirmationNote(payload);
  if (!note) {
    throw new AppError(
      `偵測到異常單據（${anomalies.map((a) => a.label).join('、')}），請確認並填寫備註後再送出。`,
      'ANOMALY_CONFIRM_REQUIRED',
      { code: 'ANOMALY_CONFIRM_REQUIRED', anomalies },
    );
  }
  return anomalies;
}

/** 稽核 note：異常項＋確認備註；無異常回 null（不污染一般稽核）。 */
export function anomalyAuditNote(payload = {}) {
  const anomalies = Array.isArray(payload?.anomalies) ? payload.anomalies : [];
  const creditWarnings = Array.isArray(payload?.credit_warnings) ? payload.credit_warnings : [];
  const note = confirmationNote(payload);
  if ((anomalies.length === 0 && creditWarnings.length === 0) || !note) return null;
  const parts = [];
  if (anomalies.length) {
    parts.push(`異常確認：${anomalies.map((a) => `${a.code}（${a.message}）`).join('；')}`);
  }
  if (creditWarnings.length) {
    parts.push(`信用警示確認：${creditWarnings.map((a) => `${a.code}（${a.message}）`).join('；')}`);
  }
  return `${parts.join('；')}；備註：${note}`;
}

// ───────────────── B-15 非金額編輯（改備註不被警示擋） ─────────────────

function itemsAmountEqual(currentItems, bodyItems) {
  if (bodyItems === undefined) return true;
  if (!Array.isArray(bodyItems) || bodyItems.length !== currentItems.length) return false;
  return bodyItems.every((raw, index) => {
    const item = raw ?? {};
    const current = currentItems[index];
    if (Number(item.product_id) !== Number(current.product_id)) return false;
    if (Number(item.qty) !== Number(current.qty)) return false;
    if ((item.price_unit ?? current.price_unit) !== current.price_unit) return false;
    if (item.unit_price_twd == null
      || Number(item.unit_price_twd) !== Number(current.unit_price_twd)) return false;
    const nextComponents = [...(item.components ?? [])]
      .sort((a, b) => Number(a.component_product_id) - Number(b.component_product_id));
    const currentComponents = [...(current.components ?? [])]
      .sort((a, b) => Number(a.component_product_id) - Number(b.component_product_id));
    if (nextComponents.length !== currentComponents.length) return false;
    return nextComponents.every((c, i) => Number(c.component_product_id)
      === Number(currentComponents[i].component_product_id)
      && Number(c.qty_per_set) === Number(currentComponents[i].qty_per_set));
  });
}

function unchanged(body, header, fields) {
  return fields.every((field) => body[field] === undefined
    || String(body[field] ?? '') === String(header[field] ?? ''));
}

/** 銷貨僅備註/發票/到期日變更：不重跑異常/信用確認（B-15）。 */
export function isSaleNonAmountEdit(current, body = {}) {
  const { header, items } = current;
  if (!unchanged(body, header, ['customer_id', 'date'])) return false;
  if (body.tax_rate !== undefined && Number(body.tax_rate) !== Number(header.tax_rate)) return false;
  if (body.paid !== undefined && Number(body.paid) !== Number(header.paid)) return false;
  return itemsAmountEqual(items, body.items);
}

/** 進貨僅備註/供應商發票/到期日變更：不重跑異常確認。 */
export function isPurchaseNonAmountEdit(current, body = {}) {
  const { header, items } = current;
  if (!unchanged(body, header, [
    'supplier_id', 'date', 'import_mode',
    'source_currency', 'source_amount', 'source_exchange_rate',
  ])) return false;
  for (const field of ['tax_rate', 'tax_in_cost', 'customs_duty_twd', 'freight_twd', 'paid']) {
    if (body[field] !== undefined && Number(body[field]) !== Number(header[field] ?? 0)) return false;
  }
  return itemsAmountEqual(items, body.items);
}

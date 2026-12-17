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
import { lineAmount, mulDivHalfUp, periodFor, qtyToMilli } from '../../shared/domain.mjs';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const PERIOD_CLOSE_KEY = 'period_closed_through';

/** 台灣日期（Asia/Taipei）YYYY-MM-DD，不受伺服器時區影響。 */
export function todayTaipei(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** 驗證真實存在的 YYYY-MM-DD；不合法回 null（交由各 repo 原有驗證報錯）。 */
function validDate(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return null;
  const probe = new Date(Date.UTC(
    Number(value.slice(0, 4)), Number(value.slice(5, 7)) - 1, Number(value.slice(8, 10)),
  ));
  if (probe.getUTCFullYear() !== Number(value.slice(0, 4))
    || probe.getUTCMonth() !== Number(value.slice(5, 7)) - 1
    || probe.getUTCDate() !== Number(value.slice(8, 10))) return null;
  return value;
}

function requireDate(value, label) {
  const date = validDate(value);
  if (!date) {
    throw new AppError(`${label}「${value}」格式不正確，應為 YYYY-MM-DD。`, 'BAD_REQUEST', { date: value });
  }
  return date;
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
export function closePeriod(db, { through, note } = {}) {
  const date = requireDate(through, '關帳日期');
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
      note: `期間關帳至 ${date}${note && String(note).trim() ? `；備註：${String(note).trim()}` : ''}`,
    });
    return { closed_through: date, previous_closed_through: current };
  });
}

/** 解鎖（限 admin 由路由把關），原因必填，稽核留痕。 */
export function reopenPeriod(db, { reason } = {}) {
  const text = typeof reason === 'string' ? reason.trim() : '';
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
    'select id, name, product_type, avg_cost_twd, default_sale_price_twd from products where id = ?',
  ).get(Number(productId)) ?? null;
}

/** set 組成本（分/組）：Σ 每組用量 × 零件平均成本，half-up。組成取明細指定或主檔。 */
function setCostTwd(db, item, product) {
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
  let totalMilliCost = 0; // 千分之一分
  for (const c of components) {
    const comp = productRow(db, c.component_product_id);
    if (!comp || !Number.isFinite(c.qty_per_set)) continue;
    totalMilliCost += qtyToMilli(c.qty_per_set, '每組用量') * Number(comp.avg_cost_twd ?? 0);
  }
  return mulDivHalfUp(totalMilliCost, 1, 1000);
}

/** 銷貨明細有效單價：明細指定 → 客戶別價格 → 預設售價（與 sales.normalizeItems 同序）。 */
function effectiveSalePrice(db, item, product, customerId) {
  if (item.unit_price_twd != null) return item.unit_price_twd;
  if (customerId != null) {
    const row = db.prepare(
      'select price_twd from customer_prices where customer_id = ? and product_id = ?',
    ).get(Number(customerId), product.id);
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
    const price = effectiveSalePrice(db, item, product, payload.customer_id);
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
    const cost = product.product_type === 'set'
      ? setCostTwd(db, item, product)
      : Number(product.avg_cost_twd ?? 0);
    if (cost > 0 && price < cost) {
      out.push({
        code: 'BELOW_COST',
        label: '低於成本',
        message: `第 ${index + 1} 列商品「${product.name}」單價 ${price} 分低於${product.product_type === 'set' ? '組成本' : '平均成本'} ${cost} 分`,
        index: index + 1,
        product_id: product.id,
        unit_price_twd: price,
        cost_twd: cost,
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
    case 'return':
      return dateAnomalies(data.date, '退貨單', today);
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
  const note = typeof payload?.anomaly_note === 'string' ? payload.anomaly_note.trim() : '';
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
  const note = typeof payload?.anomaly_note === 'string' ? payload.anomaly_note.trim() : '';
  if (anomalies.length === 0 || !note) return null;
  const list = anomalies.map((a) => `${a.code}（${a.message}）`).join('；');
  return `異常確認：${list}；備註：${note}`;
}

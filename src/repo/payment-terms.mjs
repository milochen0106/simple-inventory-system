// Sprint 10（M2）：付款條件結構化、到期日推算、收付款方式結構化。
//
// 付款條件（客戶／供應商主檔，逐對象可設定）：
//   payment_term_type   monthly（月結）| prepaid（預付）| custom（自訂天數）
//   payment_cutoff_day  月結結帳日（1–31，預設 25，配合 26–25 月結期）
//   payment_due_rule    月結到期規則：next_month_end（次月月底，預設）
//                       | next_month_day（次月指定日）| days_after_cutoff（結帳日後 N 天）
//   payment_due_day     next_month_day 的指定日（1–31，超過該月天數取月底）
//   payment_custom_days custom 的天數（單據日 + N 天）；days_after_cutoff 的 N
//
// 到期推算（月結）：單據日所屬結帳期以 cutoff_day 為期末——
//   單據日 <= 本月 cutoff 日 → 期末 = 本月 cutoff 日；否則期末 = 次月 cutoff 日
//   （cutoff 超過該月天數取月底）。到期日再依 due_rule 自期末推算。
//   例：cutoff 25、次月月底：2026-12-10 單 → 期末 12-25 → 到期 2027-01-31；
//       2026-12-26 單 → 期末 2027-01-25 → 到期 2027-02-28。
// 預付：到期日 = 單據日（建立即應收付）。自訂：單據日 + custom_days 天。
import { AppError } from '../errors.mjs';

export const PAYMENT_TERM_TYPES = Object.freeze(['monthly', 'prepaid', 'custom']);
export const PAYMENT_DUE_RULES = Object.freeze([
  'next_month_end', 'next_month_day', 'days_after_cutoff',
]);
export const PAYMENT_METHODS = Object.freeze(['transfer', 'cash', 'check', 'other']);
export const PAYMENT_METHOD_LABELS = Object.freeze({
  transfer: '匯款', cash: '現金', check: '支票', other: '其他',
});

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 台灣日期（Asia/Taipei）YYYY-MM-DD，不受伺服器時區影響。 */
export function todayTaipei(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** 驗證真實存在的 YYYY-MM-DD；不合法回 null。 */
export function validDateStr(value) {
  if (typeof value !== 'string') return null;
  const m = DATE_PATTERN.exec(value);
  if (!m) return null;
  const probe = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (probe.getUTCFullYear() !== Number(m[1])
    || probe.getUTCMonth() !== Number(m[2]) - 1
    || probe.getUTCDate() !== Number(m[3])) return null;
  return value;
}

/** 要求合法日期，否則丟 BAD_REQUEST（訊息帶欄位標籤）。 */
export const DATE_MIN = '2000-01-01';
export const DATE_MAX = '2100-12-31';

/** 日期須落在 DATE_MIN–DATE_MAX，否則丟 BAD_REQUEST（B-13 極端日期）。 */
export function assertDateInRange(date, label = '日期') {
  if (date < DATE_MIN || date > DATE_MAX) {
    throw new AppError(
      `${label}「${date}」超出可登錄範圍（${DATE_MIN} 至 ${DATE_MAX}），請確認年月日是否正確。`,
      'BAD_REQUEST',
      { date },
    );
  }
  return date;
}

/** 要求合法且在合理範圍內的日期（系統推算到期日可略超出上限，不受此限）。 */
export function requireDateStr(value, label) {
  if (typeof value === 'string' && DATE_PATTERN.test(value)) assertDateInRange(value, label);
  const date = validDateStr(value);
  if (!date) {
    throw new AppError(`${label}「${value}」格式不正確，應為 YYYY-MM-DD。`, 'BAD_REQUEST', { date: value });
  }
  return date;
}

function parts(date) {
  return {
    y: Number(date.slice(0, 4)), m: Number(date.slice(5, 7)), d: Number(date.slice(8, 10)),
  };
}

function fmt(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** 該月最後一天（YYYY-MM-DD）。 */
export function monthEndDate(y, m) {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return fmt(y, m, last);
}

/** 日期加 N 天（N 可負）。 */
export function addDays(date, days) {
  const { y, m, d } = parts(date);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** 兩日期相差天數（a - b）。 */
export function diffDays(a, b) {
  return Math.round(
    (Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000,
  );
}

/** 某年月的 cutoff 日期（cutoff 超過該月天數取月底）。 */
function cutoffDate(y, m, cutoffDay) {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return fmt(y, m, Math.min(cutoffDay, last));
}

/**
 * 依付款條件推算到期日。
 * @param {{payment_term_type?: string, payment_cutoff_day?: number,
 *          payment_due_rule?: string, payment_due_day?: number|null,
 *          payment_custom_days?: number|null}} terms
 * @param {string} docDate 單據日期 YYYY-MM-DD
 * @returns {string} 到期日 YYYY-MM-DD
 */
export function computeDueDate(terms, docDate) {
  const date = requireDateStr(docDate, '單據日期');
  const type = terms?.payment_term_type ?? 'monthly';
  if (type === 'prepaid') return date;
  if (type === 'custom') {
    const days = Number.isInteger(terms?.payment_custom_days) ? terms.payment_custom_days : 30;
    return addDays(date, days);
  }
  // monthly
  const cutoffDay = Number.isInteger(terms?.payment_cutoff_day)
    ? Math.min(31, Math.max(1, terms.payment_cutoff_day)) : 25;
  const { y, m } = parts(date);
  let periodEnd = cutoffDate(y, m, cutoffDay);
  if (date > periodEnd) {
    const next = m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 };
    periodEnd = cutoffDate(next.y, next.m, cutoffDay);
  }
  const rule = terms?.payment_due_rule ?? 'next_month_end';
  const pe = parts(periodEnd);
  const next = pe.m === 12 ? { y: pe.y + 1, m: 1 } : { y: pe.y, m: pe.m + 1 };
  if (rule === 'next_month_day') {
    const day = Number.isInteger(terms?.payment_due_day) ? terms.payment_due_day : 31;
    return cutoffDate(next.y, next.m, Math.min(31, Math.max(1, day)));
  }
  if (rule === 'days_after_cutoff') {
    const days = Number.isInteger(terms?.payment_custom_days) ? terms.payment_custom_days : 30;
    return addDays(periodEnd, days);
  }
  return monthEndDate(next.y, next.m);
}

/** 由主檔列取出付款條件（缺欄位時給預設，遷移前舊列亦可推算）。 */
export function termsFromParty(party) {
  return {
    payment_term_type: party?.payment_term_type
      ?? (party?.payment_type === 'prepaid' ? 'prepaid' : 'monthly'),
    payment_cutoff_day: party?.payment_cutoff_day ?? 25,
    payment_due_rule: party?.payment_due_rule ?? 'next_month_end',
    payment_due_day: party?.payment_due_day ?? null,
    payment_custom_days: party?.payment_custom_days ?? null,
  };
}

function normalizeIntInRange(value, { field, label, min, max, fallback = null }) {
  if (value == null || value === '') return fallback;
  const n = typeof value === 'string' && /^-?\d+$/.test(value.trim())
    ? Number(value.trim()) : value;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AppError(`${label}必須是 ${min}–${max} 的整數。`, 'BAD_REQUEST', { [field]: value });
  }
  return n;
}

/**
 * 正規化付款條件輸入（建立／編輯主檔共用）。
 * data 未提供欄位時沿用 existing（編輯）或預設（建立）。
 * payment_type 相容：未給 payment_term_type 時由 payment_type 推定
 * （prepaid→預付、monthly→月結、其他自訂字串→自訂天數）。
 */
export function normalizePaymentTerms(data = {}, existing = null) {
  const base = existing ? termsFromParty(existing) : {
    payment_term_type: null, payment_cutoff_day: 25,
    payment_due_rule: 'next_month_end', payment_due_day: null, payment_custom_days: null,
  };
  let type = data.payment_term_type
    ?? (data.payment_type != null ? null : base.payment_term_type);
  if (type == null) {
    const legacy = data.payment_type;
    type = legacy === 'prepaid' ? 'prepaid'
      : legacy == null || legacy === '' || legacy === 'monthly' ? 'monthly' : 'custom';
  }
  if (!PAYMENT_TERM_TYPES.includes(type)) {
    throw new AppError(
      `付款條件類型「${type}」不正確，必須是 monthly（月結）、prepaid（預付）或 custom（自訂天數）。`,
      'BAD_REQUEST', { payment_term_type: type },
    );
  }
  const cutoffDay = normalizeIntInRange(
    data.payment_cutoff_day !== undefined ? data.payment_cutoff_day : base.payment_cutoff_day,
    { field: 'payment_cutoff_day', label: '月結結帳日', min: 1, max: 31, fallback: 25 },
  );
  const dueRule = data.payment_due_rule ?? base.payment_due_rule ?? 'next_month_end';
  if (!PAYMENT_DUE_RULES.includes(dueRule)) {
    throw new AppError(
      `到期規則「${dueRule}」不正確，必須是 next_month_end（次月月底）、next_month_day（次月指定日）或 days_after_cutoff（結帳日後天數）。`,
      'BAD_REQUEST', { payment_due_rule: dueRule },
    );
  }
  const dueDay = normalizeIntInRange(
    data.payment_due_day !== undefined ? data.payment_due_day : base.payment_due_day,
    { field: 'payment_due_day', label: '次月到期日', min: 1, max: 31 },
  );
  const customDays = normalizeIntInRange(
    data.payment_custom_days !== undefined ? data.payment_custom_days : base.payment_custom_days,
    { field: 'payment_custom_days', label: '自訂天數', min: 0, max: 3650 },
  );
  if (type === 'monthly' && dueRule === 'next_month_day' && dueDay == null) {
    throw new AppError('到期規則為「次月指定日」時必須填寫次月到期日（1–31）。', 'BAD_REQUEST', { payment_due_day: dueDay });
  }
  if (type === 'monthly' && dueRule === 'days_after_cutoff' && customDays == null) {
    throw new AppError('到期規則為「結帳日後天數」時必須填寫天數。', 'BAD_REQUEST', { payment_custom_days: customDays });
  }
  if (type === 'custom' && customDays == null) {
    // 明確指定 custom 必須填天數；由舊 payment_type 自訂字串推定者預設 30 天。
    if (data.payment_term_type === 'custom') {
      throw new AppError('付款條件為「自訂天數」時必須填寫天數（單據日後幾天到期）。', 'BAD_REQUEST', { payment_custom_days: customDays });
    }
    return {
      payment_term_type: type, payment_cutoff_day: cutoffDay,
      payment_due_rule: dueRule, payment_due_day: dueDay, payment_custom_days: 30,
    };
  }
  return {
    payment_term_type: type,
    payment_cutoff_day: cutoffDay,
    payment_due_rule: dueRule,
    payment_due_day: dueDay,
    payment_custom_days: customDays,
  };
}

/** 付款條件中文摘要（UI／稽核用）。 */
export function paymentTermsLabel(terms) {
  const t = termsFromParty(terms);
  if (t.payment_term_type === 'prepaid') return '預付';
  if (t.payment_term_type === 'custom') return `自訂 ${t.payment_custom_days ?? 30} 天`;
  const rule = t.payment_due_rule === 'next_month_day'
    ? `次月 ${t.payment_due_day} 日到期`
    : t.payment_due_rule === 'days_after_cutoff'
      ? `結帳日後 ${t.payment_custom_days ?? 30} 天到期`
      : '次月月底到期';
  return `月結（${t.payment_cutoff_day} 日結帳、${rule}）`;
}

/**
 * 正規化收付款方式（M2 結構化）。
 * method 接受代碼（transfer/cash/check/other）或既有中文自由文字
 * （匯款／現金／支票／其他），一律存代碼；無法辨識的舊文字存 other
 * 並保留原文於 note 前綴由呼叫端決定——此處回傳 original 供稽核。
 * 支票須填票號與票到期日；非支票時票欄位清空。
 */
export function normalizePaymentMethod(data = {}) {
  const raw = data.method ?? data.payment_method ?? null;
  let method = null;
  let original = null;
  if (raw != null && String(raw).trim() !== '') {
    const text = String(raw).trim();
    // 系統內部沖抵方式（對帳單結清／退貨沖抵）保留原值，報表依方式彙總需區分。
    if (PAYMENT_METHODS.includes(text) || text === '對帳單結清' || text === '退貨沖抵') method = text;
    else {
      const byLabel = Object.entries(PAYMENT_METHOD_LABELS)
        .find(([, label]) => label === text)?.[0];
      if (byLabel) method = byLabel;
      else { method = 'other'; original = text; }
    }
  }
  let checkNo = data.check_no != null && String(data.check_no).trim() !== ''
    ? String(data.check_no).trim() : null;
  let checkDueDate = data.check_due_date != null && String(data.check_due_date).trim() !== ''
    ? requireDateStr(String(data.check_due_date).trim(), '支票到期日') : null;
  let checkCleared = data.check_cleared === 1 || data.check_cleared === true ? 1 : 0;
  // 支票票號／到期日：UI 必填，repo 容許缺漏（舊資料與批次路徑），
  // 缺到期日者不列入未兌現支票篩選。
  if (method !== 'check') {
    checkNo = null;
    checkDueDate = null;
    checkCleared = 0;
  }
  return {
    method, check_no: checkNo, check_due_date: checkDueDate,
    check_cleared: checkCleared, original_method: original,
  };
}

/** 方式代碼或舊自由文字 → 顯示標籤。 */
export function paymentMethodLabel(method) {
  if (method == null || String(method).trim() === '') return '（未填方式）';
  return PAYMENT_METHOD_LABELS[method] ?? String(method);
}

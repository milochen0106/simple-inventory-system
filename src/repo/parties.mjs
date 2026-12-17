// 供應商 / 客戶主檔 CRUD。
// 兩張表結構相同，對外共用一支 API。表名只從下方常數取得，任何情況都不把使用者輸入拼進 SQL 的表名。
import { AppError } from '../errors.mjs';
import { nowIso, tx, writeAudit } from '../db.mjs';
import { normalizeTaxId } from './tax-id.mjs';
import { normalizePaymentTerms, todayTaipei } from './payment-terms.mjs';
import { notesSummary } from './payments.mjs';
import {
  assertTextLength, MAX_ADDRESS_LENGTH, MAX_CONTACT_LENGTH, MAX_NAME_LENGTH,
  MAX_NOTE_LENGTH, MAX_PHONE_LENGTH,
} from './text-limits.mjs';

const PARTY_TABLES = Object.freeze({
  supplier: 'suppliers',
  customer: 'customers',
});

// 各類型對應的交易單據。金額全台幣分，供應商應付即 purchases.total_twd。
const PARTY_DOCS = Object.freeze({
  supplier: {
    table: 'purchases',
    column: 'supplier_id',
    label: '進貨',
  },
  customer: {
    table: 'sales',
    column: 'customer_id',
    label: '銷貨',
    totalExpr: 'total_twd',
  },
});

/** 判斷日期是否屬於「本月」（依當下系統日期判斷） */
function isCurrentMonth(dateStr) {
  if (!dateStr) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).trim());
  if (!m) return false;
  const [, y, mo] = m;
  const now = new Date();
  const nowY = now.getFullYear();
  const nowMo = now.getMonth() + 1; // JS month is 0-based
  return Number(y) === nowY && Number(mo) === nowMo;
}

/** 判斷日期是否屬於「上一個完整月份」 */
function isLastMonth(dateStr) {
  if (!dateStr) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).trim());
  if (!m) return false;
  const [, y, mo] = m;
  const now = new Date();
  const nowY = now.getFullYear();
  const nowMo = now.getMonth() + 1;
  // 如果現在是 1月，上個月就是去年的 12月
  const prevY = nowMo === 1 ? nowY - 1 : nowY;
  const prevMo = nowMo === 1 ? 12 : nowMo - 1;
  return Number(y) === prevY && Number(mo) === prevMo;
}

/** 取得當月/上月的起迄日期 (YYYY-MM-DD) */
function monthStartEnd(isCurrent) {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1; // 1-12
  if (isCurrent) {
    const start = `${y}-${String(m).padStart(2, '0')}-01`;
    const end = `${y}-${String(m).padStart(2, '0')}-31`;
    return { start, end };
  } else {
    // 上一個完整月份
    const prevMo = m === 1 ? 12 : m - 1;
    const prevY = m === 1 ? y - 1 : y;
    const start = `${prevY}-${String(prevMo).padStart(2, '0')}-01`;
    const end = `${prevY}-${String(prevMo).padStart(2, '0')}-31`;
    return { start, end };
  }
}

function emptySupplierStats() {
  return {
    total_cents: 0,
    unpaid_cents: 0,
    doc_count: 0,
    this_month_total: 0,
    last_month_unreceived: 0,
    this_month_received: 0,
    last_doc_date: null,
    overdue_cents: 0,
    overdue_count: 0,
  };
}

/**
 * 一次取回多個供應商的進貨單頭，於 JS 分組加總應付（total_twd，台幣分）。
 */
function supplierStatsByParty(db, partyIds, {
  curStart, curEnd, lastStart, lastEnd,
}) {
  const stats = new Map();
  if (partyIds.length === 0) return stats;

  const placeholders = partyIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    select p.supplier_id, p.date, p.due_date, p.paid, p.total_twd, p.paid_amount_twd
      from purchases p
     where p.supplier_id in (${placeholders})
     order by p.id
  `).all(...partyIds);

  for (const header of rows) {
    const payable = Number(header.total_twd);
    let agg = stats.get(header.supplier_id);
    if (!agg) {
      agg = emptySupplierStats();
      stats.set(header.supplier_id, agg);
    }
    agg.total_cents += payable;
    agg.doc_count += 1;
    if (agg.last_doc_date == null || header.date > agg.last_doc_date) {
      agg.last_doc_date = header.date;
    }
    agg.unpaid_cents += payable - Number(header.paid_amount_twd ?? 0);
    const balance = payable - Number(header.paid_amount_twd ?? 0);
    if (balance > 0 && header.due_date && header.due_date < todayTaipei()) {
      agg.overdue_cents += balance;
      agg.overdue_count += 1;
    }
    if (header.date >= curStart && header.date <= curEnd) {
      agg.this_month_total += payable;
      agg.this_month_received += Number(header.paid_amount_twd ?? 0);
    }
    if (header.date >= lastStart && header.date <= lastEnd) {
      agg.last_month_unreceived += payable - Number(header.paid_amount_twd ?? 0);
    }
  }

  return stats;
}

/** 與 SQLite 預設 BINARY 排序一致的比較（null 在 asc 時排最前）。 */
function compareSqlValue(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function partySortValue(row, column) {
  switch (column) {
    case 'p.id': return row.id;
    case 'p.name': return row.name;
    case 'p.updated_at': return row.updated_at;
    case 'unpaid_cents': return row.unpaid_cents;
    case 'total_cents': return row.total_cents;
    case 'last_doc_date': return row.last_doc_date;
    default: return row.id;
  }
}

function partyTable(kind) {
  const table = PARTY_TABLES[kind];
  if (!table) {
    throw new AppError(
      `往來對象類型「${kind}」不正確，必須是 supplier 或 customer`,
      'BAD_REQUEST',
      { kind },
    );
  }
  return table;
}

function partyLabel(kind) {
  return kind === 'supplier' ? '供應商' : '客戶';
}

function notFound(kind, id) {
  return new AppError(`找不到${partyLabel(kind)}（id：${id}）`, 'NOT_FOUND', { kind, id });
}

function requireName(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AppError('名稱不可空白', 'BAD_REQUEST');
  }
  assertTextLength(value.trim(), '名稱', MAX_NAME_LENGTH);
  return value.trim();
}

function normalizePaymentType(kind, value) {
  if (kind === 'customer') {
    if (value != null && value !== 'monthly') {
      throw new AppError(
        '客戶的結帳方式固定為 monthly（月結）',
        'BAD_REQUEST',
        { payment_type: value },
      );
    }
    return 'monthly';
  }

  const type = value ?? 'monthly';
  // 供應商允許自訂結帳方式（預設 monthly，接受任意非空字串）
  if (type === '' || type == null) return 'monthly';
  return String(type);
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

/** M3 信用額度（分）：0／空白／null = 不設限（存 NULL）；負數或非整數拒絕。 */
function normalizeCreditLimit(value) {
  if (value == null || value === '' || value === 0) return null;
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isInteger(n) || n < 0) {
    throw new AppError('信用額度必須是大於或等於 0 的整數（分），0 或空白表示不設限。', 'BAD_REQUEST', { credit_limit_twd: value });
  }
  return n === 0 ? null : n;
}

/**
 * N-1 分列：未兌現票據（客戶=應收票據、供應商=應付票據）與總曝險。
 * unpaid_cents 維持應收/應付帳款（單據未付餘額）語意。
 */
function withNotes(row, note) {
  const notesCents = note?.notes_twd ?? 0;
  return {
    ...row,
    notes_cents: notesCents,
    notes_overdue_cents: note?.notes_overdue_twd ?? 0,
    exposure_cents: Number(row.unpaid_cents ?? 0) + notesCents,
  };
}

/** M3 額度使用率：總曝險（應收帳款＋應收票據）／額度（未設限回 null）。 */
function withCreditUsage(row) {
  const limit = row.credit_limit_twd == null ? null : Number(row.credit_limit_twd);
  const exposure = Number(row.exposure_cents ?? row.unpaid_cents ?? 0);
  return {
    ...row,
    credit_limit_twd: limit,
    credit_usage_ratio: limit && limit > 0
      ? Math.round((exposure / limit) * 10000) / 10000 : null,
    credit_over_twd: limit && limit > 0
      ? Math.max(0, exposure - limit) : 0,
  };
}

function optionalText(value, label = '備註', max = MAX_NOTE_LENGTH) {
  if (value == null || value === '') return null;
  assertTextLength(value, label, max);
  return String(value);
}

const PARTY_SORT = Object.freeze({
  id: 'p.id',
  name: 'p.name',
  unpaid_cents: 'unpaid_cents',
  total_cents: 'total_cents',
  last_doc_date: 'last_doc_date',
  recent_tx: 'last_doc_date',
  updated_at: 'p.updated_at',
});

/**
 * 列出供應商或客戶。q 對公司名 / 聯絡人 / 電話 / 手機 / 傳真 / 地址 / 統編 / 備註做 LIKE 模糊比對。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {'supplier'|'customer'} kind
 * @param {{ q?: string, includeInactive?: boolean, payment_type?: string, status?: string, sort?: string, dir?: string }} [opts]
 */
export function listParties(db, kind, { q = '', includeInactive = false, payment_type, status, sort = '', dir = '', excludePiiSearch = false } = {}) {
  const table = partyTable(kind);
  const docs = PARTY_DOCS[kind];
  const where = [];
  const params = [];

  if (!includeInactive) where.push('p.is_active = 1');

  // Explicit param: payment_type. Backward-compat alias: status, but ONLY when it is
  // a party payment type (prepaid|monthly). Other status values are ignored here to
  // avoid semantic overload with purchases/sales paid-status filtering.
  const paymentTypeFilter = [payment_type, status]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .find((v) => v === 'prepaid' || v === 'monthly');
  if (paymentTypeFilter) {
    where.push('p.payment_type = ?');
    params.push(paymentTypeFilter);
  }

  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) {
    const like = `%${keyword}%`;
    if (excludePiiSearch) {
      // reader 個資遮蔽：遮蔽欄位（聯絡人/電話/手機/傳真/地址/統編）不參與
      // 搜尋比對，否則可用片段探測是否存在（oracle）。僅比對名稱與備註。
      where.push('(p.name like ? or p.note like ?)');
      params.push(like, like);
    } else {
      where.push('(p.name like ? or p.contact like ? or p.phone like ? or p.mobile like ? or p.fax like ? or p.address like ? or p.tax_id like ? or p.note like ?)');
      params.push(like, like, like, like, like, like, like, like);
    }
  }

  const sortKey = typeof sort === 'string' ? sort.trim() : '';
  const sortCol = PARTY_SORT[sortKey];
  const direction = String(dir ?? '').toLowerCase() === 'desc' ? 'desc' : 'asc';
  const orderBy = sortCol ? `${sortCol} ${direction}, p.id asc` : 'p.id asc';

  // 月度統計：本月/上月收入、本月已收/上月未收
  const { start: curStart, end: curEnd } = monthStartEnd(true);
  const { start: lastStart, end: lastEnd } = monthStartEnd(false);

  if (kind === 'supplier') {
    // 應付台幣必須逐行精確換算；SQLite 只能做浮點乘法，因此一次取出
    // 進貨與明細後在 JS 分組計算（不是每位供應商各查一次）。
    const parties = db.prepare(`
      select p.* from ${table} p
       ${where.length ? `where ${where.join(' and ')}` : ''}
    `).all(...params);
    const stats = supplierStatsByParty(
      db,
      parties.map((party) => party.id),
      { curStart, curEnd, lastStart, lastEnd },
    );
    const notes = notesSummary(db, 'purchase');
    const rows = parties.map((party) => {
      const agg = stats.get(party.id) ?? emptySupplierStats();
      return withNotes({
        ...party,
        total_cents: agg.total_cents,
        unpaid_cents: agg.unpaid_cents,
        doc_count: agg.doc_count,
        last_doc_date: agg.last_doc_date,
        this_month_total: agg.this_month_total,
        last_month_unreceived: agg.last_month_unreceived,
        this_month_received: agg.this_month_received,
        overdue_cents: agg.overdue_cents,
        overdue_count: agg.overdue_count,
      }, notes.by_party.get(party.id));
    });

    if (sortCol) {
      const directionMultiplier = direction === 'desc' ? -1 : 1;
      rows.sort((a, b) => {
        const cmp = compareSqlValue(
          partySortValue(a, sortCol),
          partySortValue(b, sortCol),
        );
        return cmp === 0
          ? compareSqlValue(a.id, b.id)
          : cmp * directionMultiplier;
      });
    } else {
      rows.sort((a, b) => compareSqlValue(a.id, b.id));
    }
    return rows;
  }

  const sql = `
    select p.*,
           coalesce(sum(${docs.totalExpr}), 0) as total_cents,
           coalesce(sum(${docs.totalExpr} - coalesce(d.paid_amount_twd,0)), 0) as unpaid_cents,
           count(d.id) as doc_count,
           max(d.date) as last_doc_date,
           -- 本月收入/成本
           coalesce(sum(case when d.date >= ? and d.date <= ? then ${docs.totalExpr} else 0 end), 0) as this_month_total,
           -- 上月未收/未付（未結清）
           coalesce(sum(case when d.date >= ? and d.date <= ? then ${docs.totalExpr} - coalesce(d.paid_amount_twd,0) else 0 end), 0) as last_month_unreceived,
           -- 本月已收/已付
           coalesce(sum(case when d.date >= ? and d.date <= ? then coalesce(d.paid_amount_twd,0) else 0 end), 0) as this_month_received,
           coalesce(sum(case when d.due_date is not null and d.due_date < ? and ${docs.totalExpr} - coalesce(d.paid_amount_twd,0) > 0 then ${docs.totalExpr} - coalesce(d.paid_amount_twd,0) else 0 end), 0) as overdue_cents,
           coalesce(sum(case when d.due_date is not null and d.due_date < ? and ${docs.totalExpr} - coalesce(d.paid_amount_twd,0) > 0 then 1 else 0 end), 0) as overdue_count
      from ${table} p
      left join ${docs.table} d on d.${docs.column} = p.id
     ${where.length ? `where ${where.join(' and ')}` : ''}
    group by p.id
    order by ${orderBy}
  `;
  const saleNotes = notesSummary(db, 'sale');
  const rows = db.prepare(sql)
    .all(curStart, curEnd, lastStart, lastEnd, curStart, curEnd, todayTaipei(), todayTaipei(), ...params)
    .map((row) => ({
    ...row,
    total_cents: Number(row.total_cents),
    unpaid_cents: Number(row.unpaid_cents),
    doc_count: Number(row.doc_count),
    this_month_total: Number(row.this_month_total ?? 0),
    last_month_unreceived: Number(row.last_month_unreceived ?? 0),
    this_month_received: Number(row.this_month_received ?? 0),
    overdue_cents: Number(row.overdue_cents ?? 0),
    overdue_count: Number(row.overdue_count ?? 0),
  })).map((row) => withCreditUsage(withNotes(row, saleNotes.by_party.get(row.id))));
  return rows;
}

/**
 * 取得單一供應商 / 客戶，附累計金額與單據筆數。
 *
 * total_cents / unpaid_cents 一律為台幣分：
 *   - 供應商：Σ含稅應付 total_twd（台幣分），不含關稅與運費。
 *   - 客戶：Σ(含稅銷貨 TWD)。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {'supplier'|'customer'} kind
 * @param {number} id
 */
export function getParty(db, kind, id) {
  const table = partyTable(kind);
  const party = db.prepare(`select * from ${table} where id = ?`).get(id);
  if (!party) throw notFound(kind, id);

  const docs = PARTY_DOCS[kind];
  const { start: curStart, end: curEnd } = monthStartEnd(true);
  const { start: lastStart, end: lastEnd } = monthStartEnd(false);

  if (kind === 'supplier') {
    const agg = supplierStatsByParty(
      db,
      [id],
      { curStart, curEnd, lastStart, lastEnd },
    ).get(id) ?? emptySupplierStats();
    return withNotes({
      ...party,
      total_cents: agg.total_cents,
      unpaid_cents: agg.unpaid_cents,
      doc_count: agg.doc_count,
      this_month_total: agg.this_month_total,
      last_month_unreceived: agg.last_month_unreceived,
      this_month_received: agg.this_month_received,
      overdue_cents: agg.overdue_cents,
      overdue_count: agg.overdue_count,
    }, notesSummary(db, 'purchase', { partyId: id }).by_party.get(id));
  }

  const totals = db.prepare(
    `select
       coalesce(sum(${docs.totalExpr}), 0) as total_cents,
       coalesce(sum(${docs.totalExpr} - coalesce(paid_amount_twd,0)), 0) as unpaid_cents,
       count(*) as doc_count,
       -- 本月收入/成本
       coalesce(sum(case when date >= ? and date <= ? then ${docs.totalExpr} else 0 end), 0) as this_month_total,
       -- 上月未收/未付（未結清）
       coalesce(sum(case when date >= ? and date <= ? then ${docs.totalExpr} - coalesce(paid_amount_twd,0) else 0 end), 0) as last_month_unreceived,
       -- 本月已收/已付
       coalesce(sum(case when date >= ? and date <= ? then coalesce(paid_amount_twd,0) else 0 end), 0) as this_month_received,
       coalesce(sum(case when due_date is not null and due_date < ? and total_twd - coalesce(paid_amount_twd,0) > 0 then total_twd - coalesce(paid_amount_twd,0) else 0 end), 0) as overdue_cents,
       coalesce(sum(case when due_date is not null and due_date < ? and total_twd - coalesce(paid_amount_twd,0) > 0 then 1 else 0 end), 0) as overdue_count
      from ${docs.table}
     where ${docs.column} = ?
    `,
  ).get(curStart, curEnd, lastStart, lastEnd, curStart, curEnd, todayTaipei(), todayTaipei(), id);

  return withCreditUsage(withNotes({
    ...party,
    total_cents: Number(totals.total_cents),
    unpaid_cents: Number(totals.unpaid_cents),
    doc_count: Number(totals.doc_count),
    this_month_total: Number(totals.this_month_total ?? 0),
    last_month_unreceived: Number(totals.last_month_unreceived ?? 0),
    this_month_received: Number(totals.this_month_received ?? 0),
    overdue_cents: Number(totals.overdue_cents ?? 0),
    overdue_count: Number(totals.overdue_count ?? 0),
  }, notesSummary(db, 'sale', { partyId: id }).by_party.get(id)));
}

/**
 * 新增供應商或客戶，回傳新 id。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {'supplier'|'customer'} kind
 * @param {{ name: string, contact?: string|null, phone?: string|null,
 *           mobile?: string|null, address?: string|null, tax_id?: string|null,
 *           payment_type?: 'prepaid'|'monthly', note?: string|null }} data
 */
export function createParty(db, kind, data = {}) {
  const table = partyTable(kind);
  const name = requireName(data.name);
  const terms = normalizePaymentTerms(data);
  let paymentType = normalizePaymentType(kind, data.payment_type);
  // 供應商：給了結構化條件但未給舊 payment_type 時，同步舊欄位為條件類型。
  if (kind === 'supplier' && data.payment_type == null
    && (data.payment_term_type != null || data.payment_cutoff_day != null
      || data.payment_due_rule != null || data.payment_custom_days != null)) {
    paymentType = terms.payment_term_type;
  }
  const creditLimit = kind === 'customer' ? normalizeCreditLimit(data.credit_limit_twd) : null;
  const taxId = normalizeTaxId(data.tax_id);

  return tx(db, () => {
    const result = db.prepare(
      `insert into ${table} (name, contact, phone, mobile, fax, address, tax_id, payment_type,
              payment_term_type, payment_cutoff_day, payment_due_rule, payment_due_day,
              payment_custom_days, ${kind === 'customer' ? 'credit_limit_twd, ' : ''}note, is_active)
            values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${kind === 'customer' ? '?, ' : ''}?, 1)`,
    ).run(
      name,
      optionalText(data.contact, '聯絡人', MAX_CONTACT_LENGTH),
      optionalText(data.phone, '電話', MAX_PHONE_LENGTH),
      optionalText(data.mobile, '手機', MAX_PHONE_LENGTH),
      optionalText(data.fax, '傳真', MAX_PHONE_LENGTH),
      optionalText(data.address, '地址', MAX_ADDRESS_LENGTH),
      taxId,
      paymentType,
      terms.payment_term_type,
      terms.payment_cutoff_day,
      terms.payment_due_rule,
      terms.payment_due_day,
      terms.payment_custom_days,
      ...(kind === 'customer' ? [creditLimit] : []),
      optionalText(data.note),
    );
    const id = Number(result.lastInsertRowid);
    writeAudit(db, { action: 'create', table, recordId: id, after: getParty(db, kind, id) });
    return id;
  });
}

/**
 * 更新供應商或客戶。支援部分更新（例如只切換 is_active）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {'supplier'|'customer'} kind
 * @param {number} id
 * @param {object} data
 */
export function updateParty(db, kind, id, data = {}) {
  return tx(db, () => {
  const table = partyTable(kind);
  const before = getParty(db, kind, id);

  const sets = [];
  const params = [];

  if (Object.hasOwn(data, 'name')) {
    sets.push('name = ?');
    params.push(requireName(data.name));
  }
  if (Object.hasOwn(data, 'contact')) {
    sets.push('contact = ?');
    params.push(optionalText(data.contact, '聯絡人', MAX_CONTACT_LENGTH));
  }
  if (Object.hasOwn(data, 'phone')) {
    sets.push('phone = ?');
    params.push(optionalText(data.phone, '電話', MAX_PHONE_LENGTH));
  }
  if (Object.hasOwn(data, 'mobile')) {
    sets.push('mobile = ?');
    params.push(optionalText(data.mobile, '手機', MAX_PHONE_LENGTH));
  }
  if (Object.hasOwn(data, 'fax')) {
    sets.push('fax = ?');
    params.push(optionalText(data.fax, '傳真', MAX_PHONE_LENGTH));
  }
  if (Object.hasOwn(data, 'address')) {
    sets.push('address = ?');
    params.push(optionalText(data.address, '地址', MAX_ADDRESS_LENGTH));
  }
  if (Object.hasOwn(data, 'tax_id')) {
    sets.push('tax_id = ?');
    // TAX-2：與既有值相同不檢核（舊資料不合規不阻擋其他欄位編輯），變更才檢核新值。
    params.push(normalizeTaxId(data.tax_id, { existing: before.tax_id }));
  }
  if (Object.hasOwn(data, 'payment_type')) {
    sets.push('payment_type = ?');
    params.push(normalizePaymentType(kind, data.payment_type));
  }
  const termFields = ['payment_term_type', 'payment_cutoff_day', 'payment_due_rule',
    'payment_due_day', 'payment_custom_days'];
  if (termFields.some((field) => Object.hasOwn(data, field))
    || Object.hasOwn(data, 'payment_type')) {
    const terms = normalizePaymentTerms(data, before);
    for (const field of termFields) {
      sets.push(`${field} = ?`);
      params.push(terms[field]);
    }
    if (kind === 'supplier' && !Object.hasOwn(data, 'payment_type')
      && termFields.some((field) => Object.hasOwn(data, field))) {
      sets.push('payment_type = ?');
      params.push(terms.payment_term_type);
    }
  }
  if (kind === 'customer' && Object.hasOwn(data, 'credit_limit_twd')) {
    sets.push('credit_limit_twd = ?');
    params.push(normalizeCreditLimit(data.credit_limit_twd));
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

  db.prepare(`update ${table} set ${sets.join(', ')} where id = ?`).run(...params);
  const after = getParty(db, kind, id);
  writeAudit(db, { action: 'update', table, recordId: id, before, after });
  return after;
  });
}

/**
 * 刪除供應商或客戶。有交易單據或對帳單引用時不可刪除，只能停用。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {'supplier'|'customer'} kind
 * @param {number} id
 */
export function deleteParty(db, kind, id) {
  const table = partyTable(kind);
  const docs = PARTY_DOCS[kind];

  tx(db, () => {
    const before = getParty(db, kind, id);

    const docRefs = Number(
      db.prepare(`select count(*) as c from ${docs.table} where ${docs.column} = ?`).get(id).c,
    );
    if (docRefs > 0) {
      throw new AppError(
        `此${partyLabel(kind)}已有${docs.label}紀錄，不能刪除，請改為停用`,
        'CONFLICT',
        { kind, id },
      );
    }

    const returnRefs = Number(
      db.prepare('select count(*) as c from returns where type = ? and party_id = ?').get(
        kind === 'customer' ? 'sales_return' : 'purchase_return', id,
      ).c,
    );
    if (returnRefs > 0) {
      throw new AppError(
        `此${partyLabel(kind)}已有退貨紀錄，不能刪除，請改為停用`,
        'CONFLICT',
        { kind, id },
      );
    }

    const statementRefs = Number(
      db.prepare('select count(*) as c from statements where type = ? and party_id = ?').get(kind, id).c,
    );
    if (statementRefs > 0) {
      throw new AppError(
        `此${partyLabel(kind)}已有對帳單紀錄，不能刪除，請改為停用`,
        'CONFLICT',
        { kind, id },
      );
    }

    db.prepare(`delete from ${table} where id = ?`).run(id);
    writeAudit(db, { action: 'delete', table, recordId: id, before, after: null });
  });
}

/**
 * L5：同名或同統編的既有主檔（警示用，不阻擋建立）。
 * excludeId 供編輯時排除自己；統編空白不比對。
 */
export function findPartyDuplicates(db, kind, { name, tax_id, excludeId = null } = {}) {
  const table = partyTable(kind);
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  const trimmedTaxId = typeof tax_id === 'string' ? tax_id.trim() : '';
  if (!trimmedName && !trimmedTaxId) return [];
  const rows = db.prepare(
    `select id, name, tax_id, is_active from ${table} where (name = ? or (? != '' and tax_id = ?))`,
  ).all(trimmedName, trimmedTaxId, trimmedTaxId);
  return rows
    .filter((row) => excludeId == null || Number(row.id) !== Number(excludeId))
    .map((row) => ({
      ...row,
      same_name: trimmedName !== '' && row.name === trimmedName,
      same_tax_id: trimmedTaxId !== '' && row.tax_id === trimmedTaxId,
    }));
}

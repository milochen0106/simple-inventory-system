// 期初庫存與盤點差異；庫存/移動平均由時間線重播維護。
import { AppError } from '../errors.mjs';
import { nextDocNo, nowIso, tx, writeAudit } from '../db.mjs';
import { decimalPlaces } from '../../shared/domain.mjs';
import { getProduct } from './products.mjs';
import { rebuildInventory } from './inventory.mjs';
import { assertAdjustmentPeriodUnlocked } from './statements.mjs';
import { anomalyAuditNote, assertNotClosed } from './controls.mjs';
import { assertTextLength, MAX_NOTE_LENGTH } from './text-limits.mjs';
import { assertDateInRange } from './payment-terms.mjs';
import {
  assertMoneyBound, assertProductActive, assertQtyBound, likePattern, MAX_UNIT_COST_MILLI,
} from './guards.mjs';
import { pagedQuery } from './pagination.mjs';

const REASONS = new Set(['opening', 'count', 'correction', 'damage', 'loss', 'other']);
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function normalizeDate(value) {
  const match = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
  if (match) assertDateInRange(value, '調整日期');
  if (!match) throw new AppError('日期格式不正確，請使用 YYYY-MM-DD。', 'BAD_REQUEST', { date: value });
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year)
    || date.getUTCMonth() !== Number(month) - 1
    || date.getUTCDate() !== Number(day)) {
    throw new AppError('日期不存在，請確認年月日。', 'BAD_REQUEST', { date: value });
  }
  return assertDateInRange(value, '調整日期');
}

function normalize(data) {
  const productId = Number(data.product_id);
  if (!Number.isInteger(productId) || productId <= 0) {
    throw new AppError('請選擇有效商品。', 'BAD_REQUEST', { product_id: data.product_id });
  }
  if (typeof data.qty_delta !== 'number' || !Number.isFinite(data.qty_delta) || data.qty_delta === 0) {
    throw new AppError('調整數量不可為 0，正數代表增加、負數代表減少。', 'BAD_REQUEST', { qty_delta: data.qty_delta });
  }
  assertQtyBound(data.qty_delta, '調整數量');
  if (decimalPlaces(data.qty_delta) > 3) {
    throw new AppError('第 1 列調整數量最多只能有 3 位小數', 'BAD_REQUEST', { qty_delta: data.qty_delta });
  }
  assertTextLength(data.note, '備註', MAX_NOTE_LENGTH);
  if (!REASONS.has(data.reason)) {
    throw new AppError('請選擇有效的調整原因。', 'BAD_REQUEST', { reason: data.reason });
  }
  let unitCost = null;
  if (data.qty_delta > 0) {
    if (!Number.isInteger(data.unit_cost_milli) || data.unit_cost_milli < 0) {
      throw new AppError('增加庫存時，單位成本必須是大於或等於 0 的整數（毫分，1 毫分 = 0.001 分）。', 'BAD_REQUEST', {
        unit_cost_milli: data.unit_cost_milli,
      });
    }
    unitCost = assertMoneyBound(data.unit_cost_milli, '單位成本', {
      max: MAX_UNIT_COST_MILLI, field: 'unit_cost_milli',
    });
  }
  return {
    product_id: productId,
    date: normalizeDate(data.date),
    qty_delta: data.qty_delta,
    unit_cost_milli: unitCost,
    reason: data.reason,
    note: data.note == null || data.note === '' ? null : String(data.note),
  };
}

/**
 * 從鎖定錯誤還原鎖定來源（供拒絕稽核用）。
 * PERIOD_LOCKED 自帶完整 details；舊的 LOCKED（重播改動已鎖定銷貨成本時）
 * 只有 statement_id，需再查一次帳單補齊期間與狀態。
 */
function rejectionLock(db, err) {
  if (err.code === 'PERIOD_LOCKED') return err.details;
  if (err.code === 'LOCKED' && err.details?.statement_id) {
    const row = db.prepare(
      'select period_start, period_end, doc_no, status from statements where id = ?',
    ).get(err.details.statement_id);
    if (row) {
      return {
        period_start: row.period_start,
        period_end: row.period_end,
        statement_id: err.details.statement_id,
        doc_no: row.doc_no,
        statement_status: row.status,
      };
    }
  }
  return null;
}

/** 被期間鎖定拒絕的調整嘗試寫入 audit_log（D5-8），寫入失敗不蓋掉原始錯誤。 */
function logRejectedAdjustment(db, { action, recordId, payload, lock }) {
  try {
    tx(db, () => writeAudit(db, {
      action: 'reject',
      table: 'inventory_adjustments',
      recordId: recordId ?? null,
      before: payload ?? null,
      after: null,
      note: lock
        ? `期間鎖定拒絕${action}：調整日期落在 ${lock.period_start}～${lock.period_end}，帳單 ${lock.doc_no}（${lock.statement_status}）`
        : `期間鎖定拒絕${action}`,
    }));
  } catch (err) {
    console.error('寫入拒絕稽核失敗：', err);
  }
}

export function getInventoryAdjustment(db, id) {
  const row = db.prepare(`
    select a.*, p.name as product_name, p.spec as product_spec, p.material as product_material
      from inventory_adjustments a join products p on p.id = a.product_id
     where a.id = ?
  `).get(id);
  if (!row) throw new AppError(`找不到庫存調整單（id：${id}）`, 'NOT_FOUND', { id });
  return row;
}

export function listInventoryAdjustments(db, { product_id, from, to, q = '', page, page_size } = {}) {
  const where = [];
  const params = [];
  if (product_id != null && product_id !== '') {
    where.push('a.product_id = ?');
    params.push(Number(product_id));
  }
  if (from) { where.push('a.date >= ?'); params.push(normalizeDate(from)); }
  if (to) { where.push('a.date <= ?'); params.push(normalizeDate(to)); }
  if (q.trim()) {
    where.push("(a.doc_no like ? escape '\\' or p.name like ? escape '\\' or a.reason like ? escape '\\' or a.note like ? escape '\\')");
    const like = likePattern(q.trim());
    params.push(like, like, like, like);
  }
  const whereSql = where.length ? ` where ${where.join(' and ')}` : '';
  // 中-10：帶 page/page_size 時分頁；未帶維持陣列相容。
  return pagedQuery(db, {
    countSql: `select count(*) as c from inventory_adjustments a join products p on p.id = a.product_id${whereSql}`,
    sql: `select a.*, p.name as product_name, p.spec as product_spec, p.material as product_material
      from inventory_adjustments a join products p on p.id = a.product_id${whereSql}
     order by a.date desc, a.id desc`,
    params, page, pageSize: page_size,
  });
}

export function createInventoryAdjustment(db, payload = {}) {
  const data = normalize(payload ?? {});
  try {
    return tx(db, () => {
      const product = getProduct(db, data.product_id);
      assertProductActive(product); // 中-1：停用商品禁新調整（更新歷史調整放行）
      if (product.product_type === 'set') {
        throw new AppError(`set 套件「${product.name}」不建庫存，不可庫存調整；請調整其組成零件`, 'BAD_REQUEST', { product_id: data.product_id });
      }
      // D5：交易內、寫入前檢查調整日期期間（不論是否改變平均成本，負調整亦同）。
      assertAdjustmentPeriodUnlocked(db, data.date);
      assertNotClosed(db, data.date, '庫存調整單');
      const docNo = nextDocNo(db, 'adjustment', data.date);
    const at = nowIso();
    const result = db.prepare(`
      insert into inventory_adjustments
        (doc_no, product_id, date, qty_delta, unit_cost_milli, reason, note, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(docNo, data.product_id, data.date, data.qty_delta, data.unit_cost_milli, data.reason, data.note, at, at);
      const id = Number(result.lastInsertRowid);
      rebuildInventory(db, [data.product_id]);
      writeAudit(db, { action: 'create', table: 'inventory_adjustments', recordId: id, after: getInventoryAdjustment(db, id), note: anomalyAuditNote(payload ?? {}) });
      return { id, doc_no: docNo };
    });
  } catch (err) {
    if (err instanceof AppError && (err.code === 'PERIOD_LOCKED' || err.code === 'LOCKED')) {
      logRejectedAdjustment(db, { action: 'create', recordId: null, payload: data, lock: rejectionLock(db, err) });
    }
    throw err;
  }
}

export function updateInventoryAdjustment(db, id, payload = {}) {
  let before;
  let next;
  try {
    return tx(db, () => {
      before = getInventoryAdjustment(db, id);
      next = normalize({
        product_id: payload.product_id ?? before.product_id,
        date: payload.date ?? before.date,
        qty_delta: payload.qty_delta ?? Number(before.qty_delta),
        unit_cost_milli: payload.unit_cost_milli ?? before.unit_cost_milli,
        reason: payload.reason ?? before.reason,
        note: Object.hasOwn(payload, 'note') ? payload.note : before.note,
      });
      // D5：雙向檢查原日期與新日期的期間。
      assertAdjustmentPeriodUnlocked(db, before.date);
      assertAdjustmentPeriodUnlocked(db, next.date);
      assertNotClosed(db, before.date, '庫存調整單');
      assertNotClosed(db, next.date, '庫存調整單');
      const nextProduct = getProduct(db, next.product_id);
      if (nextProduct.product_type === 'set') {
        throw new AppError(`set 套件「${nextProduct.name}」不建庫存，不可庫存調整；請調整其組成零件`, 'BAD_REQUEST', { product_id: next.product_id });
      }
    db.prepare(`
      update inventory_adjustments
         set product_id = ?, date = ?, qty_delta = ?, unit_cost_milli = ?, reason = ?, note = ?, updated_at = ?
       where id = ?
    `).run(next.product_id, next.date, next.qty_delta, next.unit_cost_milli, next.reason, next.note, nowIso(), id);
      rebuildInventory(db, [before.product_id, next.product_id]);
      writeAudit(db, { action: 'update', table: 'inventory_adjustments', recordId: id, before, after: getInventoryAdjustment(db, id), note: anomalyAuditNote(payload ?? {}) });
      return getInventoryAdjustment(db, id);
    });
  } catch (err) {
    if (err instanceof AppError && (err.code === 'PERIOD_LOCKED' || err.code === 'LOCKED')) {
      logRejectedAdjustment(db, { action: 'update', recordId: id, payload: { before, next }, lock: rejectionLock(db, err) });
    }
    throw err;
  }
}

export function deleteInventoryAdjustment(db, id) {
  let before;
  try {
    return tx(db, () => {
      before = getInventoryAdjustment(db, id);
      // D5：刪除前檢查調整日期期間。
      assertAdjustmentPeriodUnlocked(db, before.date);
      assertNotClosed(db, before.date, '庫存調整單');
      db.prepare('delete from inventory_adjustments where id = ?').run(id);
      rebuildInventory(db, [before.product_id]);
      writeAudit(db, { action: 'delete', table: 'inventory_adjustments', recordId: id, before, after: null });
    });
  } catch (err) {
    if (err instanceof AppError && (err.code === 'PERIOD_LOCKED' || err.code === 'LOCKED')) {
      logRejectedAdjustment(db, { action: 'delete', recordId: id, payload: before, lock: rejectionLock(db, err) });
    }
    throw err;
  }
}

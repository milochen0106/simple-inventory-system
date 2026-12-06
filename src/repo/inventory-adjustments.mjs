// 期初庫存與盤點差異；庫存/移動平均由時間線重播維護。
import { AppError } from '../errors.mjs';
import { nextDocNo, nowIso, tx, writeAudit } from '../db.mjs';
import { decimalPlaces } from '../../shared/domain.mjs';
import { getProduct } from './products.mjs';
import { rebuildInventory } from './inventory.mjs';

const REASONS = new Set(['opening', 'count', 'correction', 'damage', 'loss', 'other']);
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function normalizeDate(value) {
  const match = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
  if (!match) throw new AppError('日期格式不正確，請使用 YYYY-MM-DD。', 'BAD_REQUEST', { date: value });
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year)
    || date.getUTCMonth() !== Number(month) - 1
    || date.getUTCDate() !== Number(day)) {
    throw new AppError('日期不存在，請確認年月日。', 'BAD_REQUEST', { date: value });
  }
  return value;
}

function normalize(data) {
  const productId = Number(data.product_id);
  if (!Number.isInteger(productId) || productId <= 0) {
    throw new AppError('請選擇有效商品。', 'BAD_REQUEST', { product_id: data.product_id });
  }
  if (typeof data.qty_delta !== 'number' || !Number.isFinite(data.qty_delta) || data.qty_delta === 0) {
    throw new AppError('調整數量不可為 0，正數代表增加、負數代表減少。', 'BAD_REQUEST', { qty_delta: data.qty_delta });
  }
  if (decimalPlaces(data.qty_delta) > 3) {
    throw new AppError('第 1 列調整數量最多只能有 3 位小數', 'BAD_REQUEST', { qty_delta: data.qty_delta });
  }
  if (!REASONS.has(data.reason)) {
    throw new AppError('請選擇有效的調整原因。', 'BAD_REQUEST', { reason: data.reason });
  }
  let unitCost = null;
  if (data.qty_delta > 0) {
    if (!Number.isInteger(data.unit_cost_twd) || data.unit_cost_twd < 0) {
      throw new AppError('增加庫存時，單位成本必須是大於或等於 0 的整數（分）。', 'BAD_REQUEST', {
        unit_cost_twd: data.unit_cost_twd,
      });
    }
    unitCost = data.unit_cost_twd;
  }
  return {
    product_id: productId,
    date: normalizeDate(data.date),
    qty_delta: data.qty_delta,
    unit_cost_twd: unitCost,
    reason: data.reason,
    note: data.note == null || data.note === '' ? null : String(data.note),
  };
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

export function listInventoryAdjustments(db, { product_id, from, to, q = '' } = {}) {
  const where = [];
  const params = [];
  if (product_id != null && product_id !== '') {
    where.push('a.product_id = ?');
    params.push(Number(product_id));
  }
  if (from) { where.push('a.date >= ?'); params.push(normalizeDate(from)); }
  if (to) { where.push('a.date <= ?'); params.push(normalizeDate(to)); }
  if (q.trim()) {
    where.push('(a.doc_no like ? or p.name like ? or a.reason like ? or a.note like ?)');
    const like = `%${q.trim()}%`;
    params.push(like, like, like, like);
  }
  return db.prepare(`
    select a.*, p.name as product_name, p.spec as product_spec, p.material as product_material
      from inventory_adjustments a join products p on p.id = a.product_id
      ${where.length ? `where ${where.join(' and ')}` : ''}
     order by a.date desc, a.id desc
  `).all(...params);
}

export function createInventoryAdjustment(db, payload = {}) {
  const data = normalize(payload ?? {});
  return tx(db, () => {
    getProduct(db, data.product_id);
    const docNo = nextDocNo(db, 'adjustment', data.date);
    const at = nowIso();
    const result = db.prepare(`
      insert into inventory_adjustments
        (doc_no, product_id, date, qty_delta, unit_cost_twd, reason, note, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(docNo, data.product_id, data.date, data.qty_delta, data.unit_cost_twd, data.reason, data.note, at, at);
    const id = Number(result.lastInsertRowid);
    rebuildInventory(db, [data.product_id]);
    writeAudit(db, { action: 'create', table: 'inventory_adjustments', recordId: id, after: getInventoryAdjustment(db, id) });
    return { id, doc_no: docNo };
  });
}

export function updateInventoryAdjustment(db, id, payload = {}) {
  return tx(db, () => {
    const before = getInventoryAdjustment(db, id);
    const next = normalize({
      product_id: payload.product_id ?? before.product_id,
      date: payload.date ?? before.date,
      qty_delta: payload.qty_delta ?? Number(before.qty_delta),
      unit_cost_twd: payload.unit_cost_twd ?? before.unit_cost_twd,
      reason: payload.reason ?? before.reason,
      note: Object.hasOwn(payload, 'note') ? payload.note : before.note,
    });
    getProduct(db, next.product_id);
    db.prepare(`
      update inventory_adjustments
         set product_id = ?, date = ?, qty_delta = ?, unit_cost_twd = ?, reason = ?, note = ?, updated_at = ?
       where id = ?
    `).run(next.product_id, next.date, next.qty_delta, next.unit_cost_twd, next.reason, next.note, nowIso(), id);
    rebuildInventory(db, [before.product_id, next.product_id]);
    writeAudit(db, { action: 'update', table: 'inventory_adjustments', recordId: id, before, after: getInventoryAdjustment(db, id) });
    return getInventoryAdjustment(db, id);
  });
}

export function deleteInventoryAdjustment(db, id) {
  return tx(db, () => {
    const before = getInventoryAdjustment(db, id);
    db.prepare('delete from inventory_adjustments where id = ?').run(id);
    rebuildInventory(db, [before.product_id]);
    writeAudit(db, { action: 'delete', table: 'inventory_adjustments', recordId: id, before, after: null });
  });
}

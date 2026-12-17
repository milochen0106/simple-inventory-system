// D6：伺服器端分頁共用邏輯。page 未提供時回傳全部（內部呼叫相容），
// 提供時回傳 { rows, total, page, page_size, total_pages }。
import { AppError } from '../errors.mjs';

export function normalizePagination(page, pageSize) {
  if (page == null && pageSize == null) return null;
  const p = page == null ? 1 : page;
  const size = pageSize == null ? 50 : pageSize;
  if (!Number.isInteger(p) || p < 1 || p > 1000000) {
    throw new AppError('「page」必須是 1–1000000 的整數。', 'BAD_REQUEST', { page });
  }
  if (!Number.isInteger(size) || size < 1 || size > 200) {
    throw new AppError('「page_size」必須是 1–200 的整數。', 'BAD_REQUEST', { page_size: pageSize });
  }
  return { page: p, pageSize: size };
}

export function pagedQuery(db, { countSql, sql, params = [], page, pageSize }) {
  const pg = normalizePagination(page, pageSize);
  if (!pg) return db.prepare(sql).all(...params);
  const total = Number(db.prepare(countSql).get(...params).c);
  const rows = db.prepare(`${sql} limit ? offset ?`)
    .all(...params, pg.pageSize, (pg.page - 1) * pg.pageSize);
  return {
    rows,
    total,
    page: pg.page,
    page_size: pg.pageSize,
    total_pages: total === 0 ? 0 : Math.ceil(total / pg.pageSize),
  };
}

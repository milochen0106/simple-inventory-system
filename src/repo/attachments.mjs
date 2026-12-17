// 單據附件（Sprint 11 / F5）：進貨/銷貨/退貨單附件中繼資料與實體檔生命週期。
// 權限在 API 層：admin/operator 上傳下載、刪除限 admin、reader 完全不可見。
// 本層負責：單據存在驗證、寫檔+建紀錄原子性、刪除留稽核、單據刪除時連帶清除。

import { renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { nowIso, tx, writeAudit } from '../db.mjs';
import { AppError } from '../errors.mjs';
import { assertNotClosed } from './controls.mjs';
import {
  ATTACHMENT_DOC_TYPES,
  attachmentsDir,
  attachmentsDirForDb,
  ensureAttachmentsDir,
  fsyncDir,
  newStoredName,
  readAttachmentFile,
  resolveAttachmentPath,
  sha256Hex,
  unlinkAttachmentFiles,
  validateAttachmentUpload,
  writeFileFsync,
} from '../attachment-store.mjs';

const DOC_LABELS = { purchase: '進貨單', sale: '銷貨單', return: '退貨單' };

// B-11：每張單據附件份數與總量上限（單檔上限見 attachment-store）。
export const MAX_ATTACHMENTS_PER_DOC = 50;
export const MAX_ATTACHMENT_TOTAL_BYTES_PER_DOC = 100 * 1024 * 1024; // 100 MiB/單

export function assertAttachmentDocType(docType) {
  if (!ATTACHMENT_DOC_TYPES[docType]) {
    throw new AppError(`未知的附件單據類型「${docType}」。`, 'BAD_REQUEST', { doc_type: docType });
  }
  return docType;
}

function assertDocExists(db, docType, docId) {
  const table = ATTACHMENT_DOC_TYPES[assertAttachmentDocType(docType)];
  const row = db.prepare(`select id, doc_no, date from ${table} where id = ?`).get(docId);
  if (!row) {
    throw new AppError(`找不到${DOC_LABELS[docType]}（id：${docId}）`, 'NOT_FOUND', { id: docId });
  }
  return row;
}

function publicRow(row) {
  return {
    id: row.id,
    doc_type: row.doc_type,
    doc_id: row.doc_id,
    original_name: row.original_name,
    mime: row.mime,
    size_bytes: row.size_bytes,
    sha256: row.sha256,
    uploaded_by: row.uploaded_by,
    uploaded_by_name: row.uploaded_by_name,
    created_at: row.created_at,
  };
}

export function listAttachments(db, docType, docId) {
  assertDocExists(db, docType, docId);
  return db.prepare(
    'select * from attachments where doc_type = ? and doc_id = ? order by id',
  ).all(docType, docId).map(publicRow);
}

/**
 * 上傳附件：先檢核類型/大小/magic，寫入暫存檔後 rename 就位，再於交易內建紀錄+稽核；
 * 交易失敗時刪除實體檔，不留孤兒。user 為目前登入者 { id, username }。
 */
export function createAttachment(db, {
  docType, docId, filename, contentType = '', data, user = null,
  attachmentsDir: attachmentsDirOption = null,
}) {
  // N3：附件目錄跟隨 DB 檔案位置（整包搬移 data/ 仍一致）。
  const attachmentsDir = attachmentsDirOption ?? attachmentsDirForDb(db);
  const doc = assertDocExists(db, docType, docId);
  // B-08：關帳期間單據附件不可新增（證據文件增刪比照單據鎖定）。
  assertNotClosed(db, doc.date, `${DOC_LABELS[docType]}附件`);
  const usage = db.prepare(
    'select count(*) as c, coalesce(sum(size_bytes), 0) as bytes from attachments where doc_type = ? and doc_id = ?',
  ).get(docType, docId);
  if (Number(usage.c) >= MAX_ATTACHMENTS_PER_DOC) {
    throw new AppError(
      `此單據附件已達上限 ${MAX_ATTACHMENTS_PER_DOC} 份，不可再上傳；請管理者先刪除不必要的附件。`,
      'CONFLICT', { doc_type: docType, doc_id: docId, count: Number(usage.c) },
    );
  }
  if (Number(usage.bytes) + data.length > MAX_ATTACHMENT_TOTAL_BYTES_PER_DOC) {
    throw new AppError(
      `此單據附件總量將超過上限 ${MAX_ATTACHMENT_TOTAL_BYTES_PER_DOC / (1024 * 1024)} MiB，不可再上傳；請管理者先刪除不必要的附件。`,
      'CONFLICT', { doc_type: docType, doc_id: docId, bytes: Number(usage.bytes) },
    );
  }
  const { originalName, ext, mime } = validateAttachmentUpload({ filename, contentType, data });
  const storedName = newStoredName(docType, docId, ext);
  const dir = ensureAttachmentsDir(attachmentsDir);
  const target = resolveAttachmentPath(dir, storedName);
  const staging = join(dir, `.upload-${storedName}.tmp`);
  // M-6：暫存檔寫入後 fsync、rename 後 fsync 目錄，DB 紀錄提交後斷電
  // 不會指向遺失的檔案（避免備份永遠因缺檔降級）。
  writeFileFsync(staging, data);
  try {
    renameSync(staging, target);
    fsyncDir(dir);
  } catch (err) {
    try { unlinkSync(staging); } catch { /* 清理失敗不掩蓋原錯誤 */ }
    throw err;
  }
  try {
    return tx(db, () => {
      const info = db.prepare(`
        insert into attachments
          (doc_type, doc_id, original_name, stored_name, mime, size_bytes, sha256,
           uploaded_by, uploaded_by_name, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docType, docId, originalName, storedName, mime, data.length, sha256Hex(data),
        user?.id ?? null, user?.username ?? null, nowIso(),
      );
      const row = db.prepare('select * from attachments where id = ?').get(info.lastInsertRowid);
      writeAudit(db, {
        action: 'create',
        table: 'attachments',
        recordId: row.id,
        after: { ...publicRow(row), stored_name: storedName, doc_no: doc.doc_no },
        note: `上傳附件「${originalName}」至${DOC_LABELS[docType]} ${doc.doc_no}`,
      });
      return publicRow(row);
    });
  } catch (err) {
    try { unlinkSync(target); fsyncDir(dir); } catch { /* 清理失敗不掩蓋原錯誤 */ }
    throw err;
  }
}

export function getAttachment(db, id) {
  const row = db.prepare('select * from attachments where id = ?').get(id);
  if (!row) throw new AppError(`找不到附件（id：${id}）`, 'NOT_FOUND', { id });
  return row;
}

/** 下載：回傳 { row, data }，data 已驗大小與 SHA256（不一致丟 CONFLICT）。 */
export function downloadAttachment(db, id, { attachmentsDir: dirOption = null } = {}) {
  const row = getAttachment(db, id);
  return { row: publicRow(row), data: readAttachmentFile(dirOption ?? attachmentsDirForDb(db), row) };
}

/**
 * 刪除附件（API 層限 admin）：交易內刪紀錄+稽核，提交後刪實體檔。
 * 實體檔刪除失敗（被鎖定等）不推翻已提交結果（M-6）：回成功附警示與
 * 待清理清單，待清理清單另留稽核，啟動孤兒掃描會再清理。
 */
export function deleteAttachment(db, id, { attachmentsDir: attachmentsDirOption = null } = {}) {
  const attachmentsDir = attachmentsDirOption ?? attachmentsDirForDb(db);
  const row = getAttachment(db, id);
  // B-08：關帳期間單據附件不可刪除。單據已不存在時（孤兒紀錄）不擋清理。
  const docTable = ATTACHMENT_DOC_TYPES[row.doc_type];
  const doc = docTable
    ? db.prepare(`select date from ${docTable} where id = ?`).get(row.doc_id)
    : null;
  if (doc) assertNotClosed(db, doc.date, `${DOC_LABELS[row.doc_type]}附件`);
  tx(db, () => {
    db.prepare('delete from attachments where id = ?').run(id);
    writeAudit(db, {
      action: 'delete',
      table: 'attachments',
      recordId: id,
      before: { ...publicRow(row), stored_name: row.stored_name },
      note: `刪除附件「${row.original_name}」（${DOC_LABELS[row.doc_type]} id ${row.doc_id}）`,
    });
  });
  const report = removeAttachmentFiles([row.stored_name], { attachmentsDir, db });
  return {
    ok: true,
    id,
    ...(report.warning
      ? { warning: report.warning, pending_cleanup: report.pending_cleanup }
      : {}),
  };
}

/**
 * 單據刪除連帶清除（在單據刪除的同一交易內呼叫）：刪附件紀錄並回傳 stored_name 清單，
 * 呼叫端於交易提交後以 removeAttachmentFiles 刪實體檔。留一筆彙總稽核。
 */
export function deleteAttachmentRowsForDoc(db, docType, docId) {
  const rows = db.prepare(
    'select * from attachments where doc_type = ? and doc_id = ? order by id',
  ).all(docType, docId);
  if (!rows.length) return [];
  db.prepare('delete from attachments where doc_type = ? and doc_id = ?').run(docType, docId);
  writeAudit(db, {
    action: 'delete',
    table: 'attachments',
    before: rows.map((row) => ({ ...publicRow(row), stored_name: row.stored_name })),
    note: `連同${DOC_LABELS[docType]}（id ${docId}）刪除一併移除 ${rows.length} 份附件`,
  });
  return rows.map((row) => row.stored_name);
}

/**
 * 交易提交後刪附件實體檔（M-6）：逐檔 best-effort，失敗不拋錯、不推翻
 * 已提交的刪除結果。回傳 { removed, failed, pending_cleanup, warning }；
 * 有失敗且提供 db 時，待清理清單寫入稽核，啟動孤兒掃描會再清理。
 */
export function removeAttachmentFiles(storedNames, {
  attachmentsDir: attachmentsDirOption = null, db = null,
} = {}) {
  const attachmentsDir = attachmentsDirOption
    ?? (db ? attachmentsDirForDb(db) : attachmentsDir());
  if (!storedNames?.length) {
    return { removed: [], failed: [], pending_cleanup: [], warning: null };
  }
  const { removed, failed } = unlinkAttachmentFiles(attachmentsDir, storedNames);
  const pendingCleanup = failed.map((f) => f.stored_name);
  const warning = failed.length
    ? `附件實體檔刪除失敗（可能被開啟或防毒鎖定），紀錄已刪除；`
      + `${failed.length} 份檔案列入待清理清單，重新啟動程式時將自動掃描清理`
      + `（${pendingCleanup.join('、')}）`
    : null;
  if (warning) {
    console.warn(`[附件清理] ${warning}`);
    if (db) {
      try {
        writeAudit(db, {
          action: 'delete',
          table: 'attachments',
          before: { pending_cleanup: failed },
          note: `附件實體檔刪除失敗，待清理清單：${pendingCleanup.join('、')}（啟動孤兒掃描清理）`,
        });
      } catch { /* 稽核失敗不推翻已提交結果 */ }
    }
  }
  return { removed, failed, pending_cleanup: pendingCleanup, warning };
}

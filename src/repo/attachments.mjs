// 單據附件（Sprint 11 / F5）：進貨/銷貨/退貨單附件中繼資料與實體檔生命週期。
// 權限在 API 層：admin/operator 上傳下載、刪除限 admin、reader 完全不可見。
// 本層負責：單據存在驗證、寫檔+建紀錄原子性、刪除留稽核、單據刪除時連帶清除。

import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nowIso, tx, writeAudit } from '../db.mjs';
import { AppError } from '../errors.mjs';
import {
  ATTACHMENT_DOC_TYPES,
  attachmentsDir as defaultAttachmentsDir,
  ensureAttachmentsDir,
  newStoredName,
  readAttachmentFile,
  resolveAttachmentPath,
  sha256Hex,
  unlinkAttachmentFiles,
  validateAttachmentUpload,
} from '../attachment-store.mjs';

const DOC_LABELS = { purchase: '進貨單', sale: '銷貨單', return: '退貨單' };

export function assertAttachmentDocType(docType) {
  if (!ATTACHMENT_DOC_TYPES[docType]) {
    throw new AppError(`未知的附件單據類型「${docType}」。`, 'BAD_REQUEST', { doc_type: docType });
  }
  return docType;
}

function assertDocExists(db, docType, docId) {
  const table = ATTACHMENT_DOC_TYPES[assertAttachmentDocType(docType)];
  const row = db.prepare(`select id, doc_no from ${table} where id = ?`).get(docId);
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
  attachmentsDir = defaultAttachmentsDir(),
}) {
  const doc = assertDocExists(db, docType, docId);
  const { originalName, ext, mime } = validateAttachmentUpload({ filename, contentType, data });
  const storedName = newStoredName(docType, docId, ext);
  const dir = ensureAttachmentsDir(attachmentsDir);
  const target = resolveAttachmentPath(dir, storedName);
  const staging = join(dir, `.upload-${storedName}.tmp`);
  writeFileSync(staging, data);
  try {
    renameSync(staging, target);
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
    try { unlinkSync(target); } catch { /* 清理失敗不掩蓋原錯誤 */ }
    throw err;
  }
}

export function getAttachment(db, id) {
  const row = db.prepare('select * from attachments where id = ?').get(id);
  if (!row) throw new AppError(`找不到附件（id：${id}）`, 'NOT_FOUND', { id });
  return row;
}

/** 下載：回傳 { row, data }，data 已驗大小與 SHA256（不一致丟 CONFLICT）。 */
export function downloadAttachment(db, id, { attachmentsDir = defaultAttachmentsDir() } = {}) {
  const row = getAttachment(db, id);
  return { row: publicRow(row), data: readAttachmentFile(attachmentsDir, row) };
}

/** 刪除附件（API 層限 admin）：交易內刪紀錄+稽核，提交後刪實體檔。 */
export function deleteAttachment(db, id, { attachmentsDir = defaultAttachmentsDir() } = {}) {
  const row = getAttachment(db, id);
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
  unlinkAttachmentFiles(attachmentsDir, [row.stored_name]);
  return { ok: true, id };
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

export function removeAttachmentFiles(storedNames, { attachmentsDir = defaultAttachmentsDir() } = {}) {
  if (!storedNames?.length) return 0;
  return unlinkAttachmentFiles(attachmentsDir, storedNames);
}

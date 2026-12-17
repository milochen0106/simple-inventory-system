// 附件檔案儲存層（Sprint 11 / F5）：路徑解析、檔名消毒、類型/大小檢核、SHA256。
// 不依賴 db.mjs（供 backup-bundle 與 db 遷移前備份共用，避免循環 import）。
// 附件實體檔存 data/attachments/，DB 只存中繼資料（原檔名/大小/SHA256/上傳者/時間）。

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from './errors.mjs';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 單檔上限 10 MiB（F5 決策）

export const ATTACHMENT_DOC_TYPES = Object.freeze({
  purchase: 'purchases',
  sale: 'sales',
  return: 'returns',
});

const TYPES = Object.freeze({
  '.pdf': { mime: 'application/pdf', magic: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  '.jpg': { mime: 'image/jpeg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  '.jpeg': { mime: 'image/jpeg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  '.png': {
    mime: 'image/png',
    magic: (b) => b.length >= 8
      && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
      && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  },
});

let testAttachmentsDir = null;

/**
 * 附件目錄：INVENTORY_ATTACHMENTS_DIR 可覆寫（部署/測試隔離）；
 * node --test 時隔離到暫存目錄，避免測試附件寫入正式 data/attachments；
 * 正式環境為程式根目錄 data/attachments（與 data/inventory.db 同層，F5 決策）。
 */
export function attachmentsDir() {
  const override = process.env.INVENTORY_ATTACHMENTS_DIR;
  if (override) return resolve(override);
  if (process.env.NODE_TEST_CONTEXT) {
    testAttachmentsDir ??= mkdtempSync(join(tmpdir(), 'inventory-test-attachments-'));
    return testAttachmentsDir;
  }
  return resolve(fileURLToPath(import.meta.url), '..', '..', 'data', 'attachments');
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * 原檔名消毒：只取 basename、去除控制字元與路徑分隔符、限制長度。
 * 原檔名僅作顯示與下載檔名，永遠不作為實體儲存路徑（防穿越）。
 */
export function sanitizeOriginalName(rawName) {
  let name = String(rawName ?? '').replace(/\\/g, '/');
  name = basename(name);
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (name.length > 200) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot) : '';
    name = name.slice(0, 200 - ext.length) + ext;
  }
  return name;
}

/**
 * 上傳檢核：副檔名（PDF/JPG/PNG）、宣告 MIME 與副檔名一致（octet-stream 視為未宣告）、
 * 內容 magic bytes 與類型一致、大小 1 byte–10 MiB。回傳 { originalName, ext, mime }，
 * ext 正規化（.jpeg → .jpg）。
 */
export function validateAttachmentUpload({ filename, contentType = '', data }) {
  const originalName = sanitizeOriginalName(filename);
  if (!originalName) throw new AppError('請選擇要上傳的附件檔案。', 'BAD_REQUEST');
  const dot = originalName.lastIndexOf('.');
  const rawExt = dot > 0 ? originalName.slice(dot).toLowerCase() : '';
  const type = TYPES[rawExt];
  if (!type) {
    throw new AppError('附件格式僅支援 PDF、JPG、PNG。', 'BAD_REQUEST', { filename: originalName });
  }
  const declared = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  if (declared && declared !== 'application/octet-stream' && declared !== type.mime) {
    throw new AppError(
      `附件宣告類型（${declared}）與副檔名（${rawExt}）不一致，已拒絕上傳。`,
      'BAD_REQUEST', { filename: originalName, content_type: declared },
    );
  }
  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw new AppError('附件檔案是空的，請重新選擇。', 'BAD_REQUEST');
  }
  if (data.length > MAX_ATTACHMENT_BYTES) {
    throw new AppError('附件單檔不可超過 10 MB。', 'PAYLOAD_TOO_LARGE', { size: data.length });
  }
  if (!type.magic(data)) {
    throw new AppError(
      `附件內容與副檔名（${rawExt}）不符，已拒絕上傳。`,
      'BAD_REQUEST', { filename: originalName },
    );
  }
  return { originalName, ext: rawExt === '.jpeg' ? '.jpg' : rawExt, mime: type.mime };
}

/** 實體儲存檔名：系統產生（單據類型-id-UUID.副檔名），與原檔名完全脫鉤。 */
export function newStoredName(docType, docId, ext) {
  return `${docType}-${docId}-${randomUUID()}${ext}`;
}

const STORED_NAME_PATTERN = /^[a-z]+-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|jpg|png)$/;

export function isStoredName(name) {
  return typeof name === 'string' && STORED_NAME_PATTERN.test(name);
}

/** 由 stored_name 解析實體路徑；格式不符或穿越附件目錄一律拒絕。 */
export function resolveAttachmentPath(dir, storedName) {
  if (!isStoredName(storedName)) {
    throw new AppError('附件儲存檔名不合法。', 'BAD_REQUEST', { stored_name: storedName });
  }
  const root = resolve(dir);
  const target = resolve(root, storedName);
  if (!target.startsWith(root + sep)) {
    throw new AppError('附件路徑超出附件目錄，已拒絕。', 'BAD_REQUEST');
  }
  return target;
}

export function ensureAttachmentsDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 讀取附件實體檔並驗 SHA256；遺失或不一致時丟 CONFLICT（完整性警示，不靜默）。 */
export function readAttachmentFile(dir, row) {
  const path = resolveAttachmentPath(dir, row.stored_name);
  if (!existsSync(path)) {
    throw new AppError(
      `附件「${row.original_name}」的檔案遺失（${row.stored_name}），請以備份還原或聯絡管理者。`,
      'CONFLICT', { attachment_id: row.id },
    );
  }
  const data = readFileSync(path);
  if (data.length !== Number(row.size_bytes) || sha256Hex(data) !== row.sha256) {
    throw new AppError(
      `附件「${row.original_name}」完整性檢核失敗（大小或 SHA256 不一致），已拒絕提供。`,
      'CONFLICT', { attachment_id: row.id },
    );
  }
  return data;
}

/** 刪除附件實體檔（不存在視為已刪）；回傳實際刪除數。 */
export function unlinkAttachmentFiles(dir, storedNames) {
  let removed = 0;
  for (const name of storedNames) {
    try {
      unlinkSync(resolveAttachmentPath(dir, name));
      removed += 1;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  return removed;
}

/** 清空附件目錄內容（還原舊版 DB 備份/重設時：紀錄已不存在，檔案一併清除避免孤兒）。 */
export function clearAttachmentsDir(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

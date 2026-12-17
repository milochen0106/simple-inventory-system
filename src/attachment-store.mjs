// 附件檔案儲存層（Sprint 11 / F5）：路徑解析、檔名消毒、類型/大小檢核、SHA256。
// 不依賴 db.mjs（供 backup-bundle 與 db 遷移前備份共用，避免循環 import）。
// 附件實體檔存 data/attachments/，DB 只存中繼資料（原檔名/大小/SHA256/上傳者/時間）。

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readSync, rmSync, unlinkSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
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

/**
 * 附件目錄跟隨資料庫檔案位置（part3 N3）：DB 在 <dir>/inventory.db 時
 * 附件在 <dir>/attachments，整包搬移 data/ 後仍找得到；不再固定程式
 * 目錄 data/attachments。INVENTORY_ATTACHMENTS_DIR 覆寫優先；無檔案型
 * DB（:memory:）退回 attachmentsDir() 預設（測試隔離目錄）。
 */
export function attachmentsDirForDbFile(dbFile) {
  const override = process.env.INVENTORY_ATTACHMENTS_DIR;
  if (override) return resolve(override);
  if (dbFile && dbFile !== ':memory:') return join(dirname(resolve(dbFile)), 'attachments');
  return attachmentsDir();
}

/** 由 DB 連線推導附件目錄（見 attachmentsDirForDbFile）。 */
export function attachmentsDirForDb(db) {
  let file = null;
  try {
    file = db?.prepare('PRAGMA database_list').all()
      .find((row) => row.name === 'main')?.file || null;
  } catch { /* 無法取得 DB 路徑時退回預設 */ }
  return attachmentsDirForDbFile(file);
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** 串流計算檔案大小與 SHA256（1 MiB 分段，不全量載入；M-5）。 */
export function hashFileSha256(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  let size = 0;
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, size);
      if (n === 0) break;
      hash.update(chunk.subarray(0, n));
      size += n;
    }
  } finally { closeSync(fd); }
  return { size, sha256: hash.digest('hex') };
}

/** fsync 單一檔案（寫入後呼叫，確保斷電不遺失已提交紀錄指向的檔案；M-6）。 */
export function fsyncFile(path) {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * fsync 目錄（rename/unlink 後呼叫，確保目錄項目落盤；M-6）。
 * Windows 不支援開啟目錄 fsync，失敗時靜默略過（檔案本身已 fsync）。
 */
export function fsyncDir(dir) {
  let fd;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch { /* 平台不支援目錄 fsync，略過 */ } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** 寫入檔案並 fsync 後關閉（上傳暫存檔/還原 staging 用）。 */
export function writeFileFsync(path, data) {
  const fd = openSync(path, 'w');
  try {
    let written = 0;
    while (written < data.length) {
      written += writeSync(fd, data, written, data.length - written);
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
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

const MIME_BY_STORED_EXT = Object.freeze({
  '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.png': 'image/png',
});

/**
 * 附件紀錄欄位健全性（part3 L1）：還原/驗證時逐筆核對 DB 列與 manifest，
 * 不一致或不合法（原檔名副檔名與 mime 不符、stored_name 與單據指向不符、
 * 大小/SHA 格式異常等）即拒絕。回傳錯誤訊息字串，合法回傳 null。
 * doc_id 指向的單據是否存在不在此檢查：單據刪除後附件紀錄保留為孤兒
 * 指向是既有設計（還原 sequence 下限防 id 重用），不可因此拒絕還原。
 */
export function attachmentRowFieldError(row) {
  if (!row || typeof row !== 'object') return '附件紀錄格式不符';
  if (!Object.hasOwn(ATTACHMENT_DOC_TYPES, row.doc_type)) {
    return `附件單據類型不合法：${row.doc_type}`;
  }
  if (!Number.isInteger(Number(row.doc_id)) || Number(row.doc_id) <= 0) {
    return `附件單據編號不合法：${row.doc_id}`;
  }
  const original = row.original_name;
  if (typeof original !== 'string' || !original.trim()
    || /[\\/\u0000-\u001f\u007f]/.test(original)) {
    return `附件原檔名不合法：${original}`;
  }
  const dot = original.lastIndexOf('.');
  const ext = dot > 0 ? original.slice(dot).toLowerCase() : '';
  if (!TYPES[ext] || TYPES[ext].mime !== row.mime) {
    return `附件「${original}」副檔名與類型（${row.mime}）不一致`;
  }
  if (!isStoredName(row.stored_name)) return `附件儲存檔名不合法：${row.stored_name}`;
  if (!row.stored_name.startsWith(`${row.doc_type}-${Number(row.doc_id)}-`)) {
    return `附件儲存檔名與單據指向不一致：${row.stored_name}`;
  }
  const storedExt = row.stored_name.slice(row.stored_name.lastIndexOf('.'));
  if (MIME_BY_STORED_EXT[storedExt] !== row.mime) {
    return `附件「${original}」儲存檔名副檔名與類型（${row.mime}）不一致`;
  }
  if (!Number.isInteger(Number(row.size_bytes))
    || Number(row.size_bytes) <= 0 || Number(row.size_bytes) > MAX_ATTACHMENT_BYTES) {
    return `附件「${original}」大小不合法：${row.size_bytes}`;
  }
  if (typeof row.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.sha256)) {
    return `附件「${original}」SHA256 格式不合法`;
  }
  return null;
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

/**
 * 驗證附件實體檔存在且大小/SHA256 與紀錄一致（串流逐段算 SHA，不載入
 * 全檔；M-5）。遺失或不一致丟 CONFLICT。回傳實體路徑。
 */
export function verifyAttachmentFile(dir, row) {
  const path = resolveAttachmentPath(dir, row.stored_name);
  if (!existsSync(path)) {
    throw new AppError(
      `附件「${row.original_name}」的檔案遺失（${row.stored_name}），請以備份還原或聯絡管理者。`,
      'CONFLICT', { attachment_id: row.id },
    );
  }
  const { size, sha256 } = hashFileSha256(path);
  if (size !== Number(row.size_bytes) || sha256 !== row.sha256) {
    throw new AppError(
      `附件「${row.original_name}」完整性檢核失敗（大小或 SHA256 不一致），已拒絕提供。`,
      'CONFLICT', { attachment_id: row.id },
    );
  }
  return path;
}

/** 讀取附件實體檔並驗 SHA256；遺失或不一致時丟 CONFLICT（完整性警示，不靜默）。 */
export function readAttachmentFile(dir, row) {
  // 下載用：單檔上限 10 MiB，整檔讀入有界；驗證走串流 SHA。
  return readFileSync(verifyAttachmentFile(dir, row));
}

/**
 * 刪除附件實體檔（不存在視為已刪）。逐檔 best-effort：單檔失敗（如
 * Windows 被開啟/防毒鎖定）不拋錯、不推翻已提交的 DB 刪除結果（M-6），
 * 回傳 { removed: [stored_name], failed: [{ stored_name, error }] }，
 * 呼叫端負責警示/稽核待清理清單，啟動孤兒掃描會再清理。
 */
export function unlinkAttachmentFiles(dir, storedNames) {
  const removed = [];
  const failed = [];
  for (const name of storedNames) {
    try {
      unlinkSync(resolveAttachmentPath(dir, name));
      removed.push(name);
    } catch (err) {
      if (err?.code === 'ENOENT') removed.push(name);
      else failed.push({ stored_name: name, error: err.message });
    }
  }
  if (removed.length) fsyncDir(dir);
  return { removed, failed };
}

/** 上傳暫存檔命名（.upload-<stored_name>.tmp）；孤兒掃描一併清理。 */
export function isUploadStagingName(name) {
  return typeof name === 'string'
    && name.startsWith('.upload-') && name.endsWith('.tmp')
    && isStoredName(name.slice('.upload-'.length, -'.tmp'.length));
}

/** 孤兒掃描最小檔案年齡：避免刪掉另一程序上傳中（rename 後 DB 未提交）的檔案。 */
export const ORPHAN_SWEEP_MIN_AGE_MS = 60 * 1000;

/**
 * 掃描附件目錄孤兒檔並清理（M-6）：只刪「系統命名（stored_name 或上傳
 * 暫存）且無 DB 紀錄」的一般檔案，非系統命名檔案一律保留；mtime 在
 * minAgeMs 內者保留（可能是另一程序上傳中），下次啟動再清。
 * 逐檔記錄 log；刪除失敗不拋錯、列入 failed。回傳 { removed, failed, kept_recent }。
 */
export function sweepOrphanAttachmentFiles(dir, knownStoredNames, {
  minAgeMs = ORPHAN_SWEEP_MIN_AGE_MS,
  now = Date.now(),
  log = console,
} = {}) {
  const known = new Set(knownStoredNames);
  const removed = [];
  const failed = [];
  let keptRecent = 0;
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return { removed, failed, kept_recent: 0 };
  }
  for (const name of names) {
    const isSystem = isStoredName(name) || isUploadStagingName(name);
    if (!isSystem || known.has(name)) continue;
    const path = join(dir, name);
    let stat;
    try {
      stat = lstatSync(path);
    } catch { continue; }
    if (!stat.isFile()) continue; // 目錄/symlink 等不動（刪除失敗殘留目錄人工處理）
    if (now - stat.mtimeMs < minAgeMs) { keptRecent += 1; continue; }
    try {
      unlinkSync(path);
      removed.push(name);
      log.warn(`[附件孤兒清理] 已刪除無資料庫紀錄的附件檔：${name}`);
    } catch (err) {
      failed.push({ stored_name: name, error: err.message });
      log.warn(`[附件孤兒清理] 刪除失敗（下次啟動再試）：${name}（${err.message}）`);
    }
  }
  if (removed.length) fsyncDir(dir);
  return { removed, failed, kept_recent: keptRecent };
}

/** 清空附件目錄內容（還原舊版 DB 備份/重設時：紀錄已不存在，檔案一併清除避免孤兒）。 */
export function clearAttachmentsDir(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

// 備份包（Sprint 11 / F5）：DB + 附件打包 zip，含 manifest.json（SHA256 清單）。
// 格式：inventory.db（VACUUM INTO 快照）＋ attachments/<stored_name> ＋ manifest.json。
// 不依賴 db.mjs（schema 版本由呼叫端傳入），供 backup.mjs 與 db.mjs 遷移前備份共用。
// 舊版純 .db 備份仍可還原（見 backup.mjs restoreDb 向後相容路徑）。
//
// Batch1 C組（part3 M1/M3/N7）：
// - 附件條目上限與還原讀取上限對齊（MAX_BACKUP_ATTACHMENTS），寫入端先檢查、
//   建立後立即以還原同等標準驗證，驗證不過刪除並大聲失敗，絕不留下不可還原備份。
// - 單一附件遺失/損壞不再擋住全部備份與遷移：降級備份（manifest.degraded +
//   missing_attachments 明示缺檔清單），DB 與存在附件照常備份，降級包可還原
//   （還原結果與稽核明示缺檔，附件紀錄保留）。
//
// Batch2 C組（part3 M2、part4 M-5/N8）：
// - 跨程序一致性：先 VACUUM INTO 快照、再由快照讀附件清單打包。快照後
//   另一程序新增的附件不在快照 DB、也不在 manifest，備份保持一致可還原；
//   快照後被刪除的實體檔則降級明示缺檔，不再靜默產生不一致備份。
// - 串流化：附件逐檔串流驗 SHA、zip 逐檔寫入、驗證/還原逐檔解壓與
//   SHA，不再把全部附件與整個 zip 載入記憶體（單檔邊界見 zip.mjs）。

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync,
  statSync, writeSync, fsyncSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from './errors.mjs';
import {
  MAX_ZIP_ENTRIES, isZipFile, processZipFile, readZip, writeZipFile,
} from './zip.mjs';
import {
  MAX_ATTACHMENT_BYTES, attachmentsDir as defaultAttachmentsDir, fsyncDir,
  hashFileSha256, isStoredName, resolveAttachmentPath, sha256Hex,
  verifyAttachmentFile,
} from './attachment-store.mjs';

export const BACKUP_FORMAT = 'milo-erp-backup';
export const BACKUP_FORMAT_VERSION = 1;

/** 備份可含附件上限：zip 條目上限扣掉 manifest.json 與 inventory.db。 */
export const MAX_BACKUP_ATTACHMENTS = MAX_ZIP_ENTRIES - 2;

/** manifest.json 大小上限（9,998 份附件清單約數 MiB，64 MiB 為寬鬆邊界）。 */
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

export function backupTimestamp(now = new Date()) {
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
    + `-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`
    + `-${String(now.getMilliseconds()).padStart(3, '0')}`;
}

function hasAttachmentsTable(db) {
  return Boolean(db.prepare(
    "select name from sqlite_master where type = 'table' and name = 'attachments'",
  ).get());
}

export function listAttachmentRows(db) {
  if (!hasAttachmentsTable(db)) return [];
  return db.prepare('select * from attachments order by id').all();
}

/** 缺檔警示文字：明示份數與檔名（最多列 10 份，其餘以總數表示）。 */
export function missingAttachmentsWarning(missing) {
  if (!missing?.length) return null;
  const names = missing.slice(0, 10).map((m) => m.original_name ?? m.stored_name).join('、');
  const suffix = missing.length > 10 ? `…等共 ${missing.length} 份` : '';
  return `降級備份：${missing.length} 份附件檔案遺失或損壞、未納入備份（${names}${suffix}）；`
    + '資料庫與其餘附件已備份，還原時將明示缺檔';
}

/**
 * DB 附件紀錄與 manifest 必須完全對應：存在附件（manifest.attachments）與
 * 缺檔附件（manifest.missing_attachments，降級備份）合計等於 DB 紀錄，
 * 且逐筆 SHA256/大小一致。任一不符丟 BAD_REQUEST。
 */
export function assertAttachmentRowsMatchManifest(rows, manifest) {
  const missing = manifest.missing_attachments ?? [];
  const byStored = new Map(rows.map((row) => [row.stored_name, row]));
  if (byStored.size !== manifest.attachments.length + missing.length) {
    throw new AppError(
      `備份包附件清單（存在 ${manifest.attachments.length} 份＋缺檔 ${missing.length} 份）`
      + `與資料庫附件紀錄（${rows.length} 份）不一致，無法還原。`,
      'BAD_REQUEST',
    );
  }
  for (const item of [...manifest.attachments, ...missing]) {
    const row = byStored.get(item.stored_name);
    if (!row || row.sha256 !== item.sha256 || Number(row.size_bytes) !== item.size_bytes) {
      throw new AppError(
        `備份包附件「${item.original_name ?? item.stored_name}」與資料庫紀錄不一致，無法還原。`,
        'BAD_REQUEST',
      );
    }
  }
}

/**
 * 產生備份 zip 至 dir，回傳 { path, degraded, missing_attachments, warning, file_bytes }。
 * 先 VACUUM INTO 快照、再由快照讀附件清單（M2 跨程序一致性），附件逐檔
 * 串流驗 SHA256 後逐檔寫入 zip；遺失/損壞者列入 manifest.missing_attachments
 * 降級備份（不擋備份/遷移，警示明示缺檔）。存在附件超過
 * MAX_BACKUP_ATTACHMENTS 時在寫入前丟錯；建立後立即串流驗證（條目上限、
 * manifest/附件 SHA、DB integrity 與紀錄一致），不過即刪除並丟錯。
 * 先寫暫存檔（fsync）再 rename，避免中途失敗留下半成品備份。
 * hooks.afterSnapshot 僅供測試模擬跨程序競態，路由層永不傳入。
 */
export function createBackupBundleWithReport(db, dir, {
  prefix = '進銷存-',
  attachmentsDir = defaultAttachmentsDir(),
  schemaVersion = null,
  now = new Date(),
  hooks = null,
} = {}) {
  mkdirSync(dir, { recursive: true });
  const tmpDir = mkdtempSync(join(tmpdir(), 'inventory-backup-bundle-'));
  try {
    // 1) 先快照：附件清單以快照為準，之後另一程序的新增/刪除不影響一致性。
    const dbSnapshot = join(tmpDir, 'inventory.db');
    db.prepare('VACUUM INTO ?').run(dbSnapshot);
    let rows;
    let actualSchemaVersion = schemaVersion;
    const snapshotDb = new DatabaseSync(dbSnapshot, { readOnly: true });
    try {
      rows = listAttachmentRows(snapshotDb);
      // manifest 的 schema_version 以快照 DB 實際版本為準（N7）。
      try {
        actualSchemaVersion = Number(
          snapshotDb.prepare('PRAGMA user_version').get()?.user_version ?? schemaVersion,
        );
      } catch { /* 保留呼叫端傳入值 */ }
    } finally { snapshotDb.close(); }
    hooks?.afterSnapshot?.();

    // 2) 由快照清單逐檔串流驗 SHA；缺檔/損壞降級明示，不擋備份。
    const present = [];
    const missing = [];
    for (const row of rows) {
      try {
        present.push({ row, path: verifyAttachmentFile(attachmentsDir, row) });
      } catch {
        const reason = !isStoredName(row.stored_name)
          ? 'invalid'
          : (existsSync(join(attachmentsDir, row.stored_name)) ? 'corrupt' : 'missing');
        missing.push({
          stored_name: row.stored_name,
          original_name: row.original_name,
          doc_type: row.doc_type,
          doc_id: row.doc_id,
          mime: row.mime,
          size_bytes: Number(row.size_bytes),
          sha256: row.sha256,
          reason,
        });
      }
    }
    if (present.length > MAX_BACKUP_ATTACHMENTS) {
      throw new AppError(
        `附件數量 ${present.length} 份超過備份上限 ${MAX_BACKUP_ATTACHMENTS} 份`
        + `（備份包條目上限 ${MAX_ZIP_ENTRIES}，含 manifest 與資料庫），無法建立可還原的備份；`
        + '請先刪除不需要的附件後再備份。',
        'BAD_REQUEST',
      );
    }

    const dbHash = hashFileSha256(dbSnapshot);
    const manifest = {
      format: BACKUP_FORMAT,
      format_version: BACKUP_FORMAT_VERSION,
      created_at: now.toISOString(),
      schema_version: actualSchemaVersion,
      degraded: missing.length > 0,
      database: {
        entry: 'inventory.db',
        size_bytes: dbHash.size,
        sha256: dbHash.sha256,
      },
      attachments: present.map(({ row }) => ({
        entry: `attachments/${row.stored_name}`,
        stored_name: row.stored_name,
        original_name: row.original_name,
        doc_type: row.doc_type,
        doc_id: row.doc_id,
        mime: row.mime,
        size_bytes: Number(row.size_bytes),
        sha256: row.sha256,
      })),
      missing_attachments: missing,
    };
    const file = join(dir, `${prefix}${backupTimestamp(now)}.zip`);
    const staging = `${file}.tmp-${process.pid}`;
    try {
      // 3) 逐檔串流寫入 zip（附件與 DB 由檔案串流，不全量載入）。
      writeZipFile(staging, [
        { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
        { name: 'inventory.db', filePath: dbSnapshot },
        ...present.map(({ row, path }) => ({
          name: `attachments/${row.stored_name}`,
          filePath: path,
        })),
      ], { now });
      renameSync(staging, file);
      fsyncDir(dir);
    } catch (err) {
      rmSync(staging, { force: true });
      throw err;
    }
    // 4) 建立後串流驗證與還原上限/檢查對齊：不過即刪除，不留不可還原備份。
    if (!verifyBackupBundleFile(file)) {
      rmSync(file, { force: true });
      throw new AppError(
        '備份建立後驗證失敗（與還原檢查不一致），已刪除不可還原的備份檔；請檢查附件與磁碟後重試。',
        'CONFLICT',
      );
    }
    return {
      path: file,
      degraded: missing.length > 0,
      missing_attachments: missing,
      warning: missingAttachmentsWarning(missing),
      file_bytes: statSync(file).size,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** 相容包裝：只回傳路徑（降級資訊需要時用 createBackupBundleWithReport）。 */
export function createBackupBundle(db, dir, options = {}) {
  return createBackupBundleWithReport(db, dir, options).path;
}

function bundleFail(msg) {
  throw new AppError(`備份包驗證失敗：${msg}`, 'BAD_REQUEST');
}

/**
 * manifest 與條目集合（name → { size, sha256 }）完整核對：格式、條目不多不少、
 * DB 與每份存在附件的大小/SHA256 一致、降級缺檔清單格式一致。任一不符丟錯。
 */
function validateManifest(manifest, entryMeta) {
  if (manifest?.format !== BACKUP_FORMAT) bundleFail('manifest 格式不符');
  if (manifest.format_version !== BACKUP_FORMAT_VERSION) {
    bundleFail(`不支援的備份格式版本 ${manifest.format_version}，請更新程式後再還原`);
  }
  if (!Array.isArray(manifest.attachments)) bundleFail('manifest 缺少附件清單');
  const missing = manifest.missing_attachments ?? [];
  if (!Array.isArray(missing)) bundleFail('manifest 缺檔清單格式不符');
  if (Boolean(manifest.degraded) !== (missing.length > 0)) {
    bundleFail('manifest 降級標記與缺檔清單不一致');
  }
  manifest.missing_attachments = missing;

  const dbMeta = entryMeta.get('inventory.db');
  if (!dbMeta) bundleFail('缺少 inventory.db');
  if (dbMeta.size !== manifest.database?.size_bytes
    || dbMeta.sha256 !== manifest.database?.sha256) {
    bundleFail('資料庫檔案與 manifest 的大小/SHA256 不一致');
  }

  const expected = new Set(['manifest.json', 'inventory.db']);
  const presentNames = new Set();
  for (const item of manifest.attachments) {
    if (!isStoredName(item?.stored_name)) bundleFail(`附件儲存檔名不合法：${item?.stored_name}`);
    if (item.entry !== `attachments/${item.stored_name}`) bundleFail(`附件路徑不符：${item.entry}`);
    if (presentNames.has(item.stored_name)) bundleFail(`附件重複：${item.stored_name}`);
    presentNames.add(item.stored_name);
    const meta = entryMeta.get(item.entry);
    if (!meta) bundleFail(`缺少附件檔案：${item.original_name ?? item.stored_name}`);
    if (meta.size !== item.size_bytes || meta.sha256 !== item.sha256) {
      bundleFail(`附件「${item.original_name ?? item.stored_name}」與 manifest 的大小/SHA256 不一致`);
    }
    expected.add(item.entry);
  }
  const missingNames = new Set();
  for (const item of missing) {
    if (typeof item?.stored_name !== 'string' || !item.stored_name) bundleFail('缺檔清單含不合法的儲存檔名');
    if (presentNames.has(item.stored_name) || missingNames.has(item.stored_name)) {
      bundleFail(`附件同時列入存在與缺檔清單：${item.stored_name}`);
    }
    if (!['missing', 'corrupt', 'invalid'].includes(item.reason)) {
      bundleFail(`缺檔原因不合法：${item.reason}`);
    }
    missingNames.add(item.stored_name);
  }
  for (const name of entryMeta.keys()) {
    if (!expected.has(name)) bundleFail(`含 manifest 未列出的檔案：${name}`);
  }
  return missing;
}

function parseManifest(raw) {
  if (!raw) bundleFail('缺少 manifest.json（不是本系統的備份包）');
  try { return JSON.parse(raw.toString('utf8')); } catch { bundleFail('manifest.json 不是合法 JSON'); }
  return null;
}

/**
 * 解析並完整驗證備份 zip（Buffer 版，相容既有呼叫/測試；大備份請用
 * readBackupBundleFile 串流版）。回傳 { manifest, dbData,
 * attachments: Map<stored_name, Buffer>, missingAttachments }。
 */
export function readBackupBundle(buffer) {
  const entries = readZip(buffer);
  const manifest = parseManifest(entries.get('manifest.json'));
  const entryMeta = new Map([...entries].map(([name, data]) => [
    name, { size: data.length, sha256: sha256Hex(data) },
  ]));
  const missing = validateManifest(manifest, entryMeta);
  const attachments = new Map();
  for (const item of manifest.attachments) {
    attachments.set(item.stored_name, entries.get(item.entry));
  }
  return {
    manifest, dbData: entries.get('inventory.db'), attachments, missingAttachments: missing,
  };
}

/**
 * 串流解析並完整驗證備份 zip 檔案（M-5）：逐檔解壓、逐檔 SHA，
 * 不把全部附件載入記憶體。選項：
 * - extractAttachmentsTo：附件逐檔解壓至此目錄（每檔 fsync）；僅寫入
 *   attachments/<系統命名> 條目，其餘條目只驗證不落地。
 * - dbOutPath：inventory.db 解壓至此路徑（fsync）。
 * 附件條目超過單檔上限（10 MiB）或 manifest 過大直接拒絕並明示。
 * 驗證失敗丟 BAD_REQUEST；已落地的暫存檔由呼叫端清理。
 * 回傳 { manifest, missingAttachments, attachmentNames }。
 */
export function readBackupBundleFile(file, {
  extractAttachmentsTo = null,
  dbOutPath = null,
} = {}) {
  if (extractAttachmentsTo) mkdirSync(extractAttachmentsTo, { recursive: true });
  const entryMeta = new Map();
  let manifestRaw = null;
  processZipFile(file, (meta, readChunks) => {
    const hash = createHash('sha256');
    let size = 0;
    let outFd = null;
    let manifestChunks = null;
    if (meta.name === 'manifest.json') {
      if (meta.size > MAX_MANIFEST_BYTES) {
        bundleFail(`manifest.json 過大（${meta.size} bytes，上限 ${MAX_MANIFEST_BYTES} bytes）`);
      }
      manifestChunks = [];
    } else if (meta.name === 'inventory.db' && dbOutPath) {
      outFd = openSync(dbOutPath, 'w');
    } else if (meta.name.startsWith('attachments/')) {
      const storedName = meta.name.slice('attachments/'.length);
      if (isStoredName(storedName) && meta.size > MAX_ATTACHMENT_BYTES) {
        bundleFail(
          `附件「${storedName}」超過單檔上限 ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MiB，無法還原`,
        );
      }
      if (extractAttachmentsTo && isStoredName(storedName)) {
        outFd = openSync(resolveAttachmentPath(extractAttachmentsTo, storedName), 'w');
      }
    }
    try {
      readChunks((chunk) => {
        hash.update(chunk);
        size += chunk.length;
        if (manifestChunks) manifestChunks.push(Buffer.from(chunk));
        if (outFd !== null) {
          let written = 0;
          while (written < chunk.length) {
            written += writeSync(outFd, chunk, written, chunk.length - written);
          }
        }
      });
      if (outFd !== null) fsyncSync(outFd);
    } finally {
      if (outFd !== null) closeSync(outFd);
    }
    if (manifestChunks) manifestRaw = Buffer.concat(manifestChunks);
    entryMeta.set(meta.name, { size, sha256: hash.digest('hex') });
  });
  if (extractAttachmentsTo) fsyncDir(extractAttachmentsTo);
  const manifest = parseManifest(manifestRaw);
  const missing = validateManifest(manifest, entryMeta);
  return {
    manifest,
    missingAttachments: missing,
    attachmentNames: manifest.attachments.map((item) => item.stored_name),
  };
}

/**
 * 驗證備份 zip 包可還原（不丟錯，串流驗證）：條目上限、manifest/附件 SHA、
 * DB integrity、manifest schema_version 與 DB 實際版本一致、附件紀錄與
 * manifest（存在＋缺檔）一致。供建立後驗證與自動備份把關共用。
 */
export function verifyBackupBundleFile(file) {
  let workDir = null;
  try {
    workDir = mkdtempSync(join(tmpdir(), 'inventory-verify-bundle-'));
    const dbPath = join(workDir, 'inventory.db');
    const bundle = readBackupBundleFile(file, { dbOutPath: dbPath });
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = check.prepare('PRAGMA integrity_check').all();
      if (!(rows.length === 1 && rows[0].integrity_check === 'ok')) return false;
      if (bundle.manifest.schema_version != null) {
        const version = Number(check.prepare('PRAGMA user_version').get()?.user_version);
        if (version !== Number(bundle.manifest.schema_version)) return false;
      }
      assertAttachmentRowsMatchManifest(listAttachmentRows(check), bundle.manifest);
      return true;
    } finally { check.close(); }
  } catch {
    return false;
  } finally {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }
}

/** 備份檔是否為 zip 備份包（只讀檔頭判斷；舊版 .db 回傳 false）。 */
export function isBundleFile(file) {
  return isZipFile(file);
}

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

import { DatabaseSync } from 'node:sqlite';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from './errors.mjs';
import { MAX_ZIP_ENTRIES, createZip, readZip } from './zip.mjs';
import {
  attachmentsDir as defaultAttachmentsDir, isStoredName, readAttachmentFile, sha256Hex,
} from './attachment-store.mjs';

export const BACKUP_FORMAT = 'milo-erp-backup';
export const BACKUP_FORMAT_VERSION = 1;

/** 備份可含附件上限：zip 條目上限扣掉 manifest.json 與 inventory.db。 */
export const MAX_BACKUP_ATTACHMENTS = MAX_ZIP_ENTRIES - 2;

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
 * 產生備份 zip 至 dir，回傳 { path, degraded, missing_attachments, warning }。
 * 附件逐檔驗 SHA256 後打包；遺失/損壞者列入 manifest.missing_attachments
 * 降級備份（不擋備份/遷移，警示明示缺檔）。存在附件超過
 * MAX_BACKUP_ATTACHMENTS 時在寫入前丟錯；建立後立即驗證（條目上限、
 * manifest/附件 SHA、DB integrity 與紀錄一致），不過即刪除並丟錯。
 * 先寫暫存檔再 rename，避免中途失敗留下半成品備份。
 */
export function createBackupBundleWithReport(db, dir, {
  prefix = '進銷存-',
  attachmentsDir = defaultAttachmentsDir(),
  schemaVersion = null,
  now = new Date(),
} = {}) {
  mkdirSync(dir, { recursive: true });
  const rows = listAttachmentRows(db);
  const present = [];
  const missing = [];
  for (const row of rows) {
    try {
      present.push({ row, data: readAttachmentFile(attachmentsDir, row) });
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

  const tmpDir = mkdtempSync(join(tmpdir(), 'inventory-backup-bundle-'));
  try {
    const dbSnapshot = join(tmpDir, 'inventory.db');
    db.prepare('VACUUM INTO ?').run(dbSnapshot);
    const dbData = readFileSync(dbSnapshot);
    // manifest 的 schema_version 以 DB 實際版本為準（N7：驗證時逐一核對，
    // 不再是呼叫端宣稱值）；讀不到才退回呼叫端傳入值。
    let actualSchemaVersion = schemaVersion;
    try {
      actualSchemaVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? schemaVersion);
    } catch { /* 保留呼叫端傳入值 */ }
    const manifest = {
      format: BACKUP_FORMAT,
      format_version: BACKUP_FORMAT_VERSION,
      created_at: now.toISOString(),
      schema_version: actualSchemaVersion,
      degraded: missing.length > 0,
      database: {
        entry: 'inventory.db',
        size_bytes: dbData.length,
        sha256: sha256Hex(dbData),
      },
      attachments: present.map(({ row, data }) => ({
        entry: `attachments/${row.stored_name}`,
        stored_name: row.stored_name,
        original_name: row.original_name,
        doc_type: row.doc_type,
        doc_id: row.doc_id,
        mime: row.mime,
        size_bytes: data.length,
        sha256: row.sha256,
      })),
      missing_attachments: missing,
    };
    const zip = createZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      { name: 'inventory.db', data: dbData },
      ...present.map(({ row, data }) => ({
        name: `attachments/${row.stored_name}`,
        data,
      })),
    ], { now });
    const file = join(dir, `${prefix}${backupTimestamp(now)}.zip`);
    const staging = `${file}.tmp-${process.pid}`;
    try {
      writeFileSync(staging, zip);
      renameSync(staging, file);
    } catch (err) {
      rmSync(staging, { force: true });
      throw err;
    }
    // 備份後驗證與還原上限/檢查對齊：不過即刪除，不留不可還原的「成功」備份。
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
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** 相容包裝：只回傳路徑（降級資訊需要時用 createBackupBundleWithReport）。 */
export function createBackupBundle(db, dir, options = {}) {
  return createBackupBundleWithReport(db, dir, options).path;
}

/**
 * 解析並完整驗證備份 zip：manifest 格式、條目集合與 manifest 完全一致（不多不少）、
 * DB 與每份存在附件的大小/SHA256 與 manifest 一致、降級缺檔清單格式一致。
 * 任一不符丟 BAD_REQUEST，不回傳部分結果。
 * 回傳 { manifest, dbData, attachments: Map<stored_name, Buffer>, missingAttachments }。
 */
export function readBackupBundle(buffer) {
  const fail = (msg) => { throw new AppError(`備份包驗證失敗：${msg}`, 'BAD_REQUEST'); };
  const entries = readZip(buffer);
  const manifestRaw = entries.get('manifest.json');
  if (!manifestRaw) fail('缺少 manifest.json（不是本系統的備份包）');
  let manifest;
  try { manifest = JSON.parse(manifestRaw.toString('utf8')); } catch { fail('manifest.json 不是合法 JSON'); }
  if (manifest?.format !== BACKUP_FORMAT) fail('manifest 格式不符');
  if (manifest.format_version !== BACKUP_FORMAT_VERSION) {
    fail(`不支援的備份格式版本 ${manifest.format_version}，請更新程式後再還原`);
  }
  if (!Array.isArray(manifest.attachments)) fail('manifest 缺少附件清單');
  const missing = manifest.missing_attachments ?? [];
  if (!Array.isArray(missing)) fail('manifest 缺檔清單格式不符');
  if (Boolean(manifest.degraded) !== (missing.length > 0)) {
    fail('manifest 降級標記與缺檔清單不一致');
  }
  manifest.missing_attachments = missing;

  const dbData = entries.get('inventory.db');
  if (!dbData) fail('缺少 inventory.db');
  if (dbData.length !== manifest.database?.size_bytes
    || sha256Hex(dbData) !== manifest.database?.sha256) {
    fail('資料庫檔案與 manifest 的大小/SHA256 不一致');
  }

  const attachments = new Map();
  const expected = new Set(['manifest.json', 'inventory.db']);
  for (const item of manifest.attachments) {
    if (!isStoredName(item?.stored_name)) fail(`附件儲存檔名不合法：${item?.stored_name}`);
    if (item.entry !== `attachments/${item.stored_name}`) fail(`附件路徑不符：${item.entry}`);
    if (attachments.has(item.stored_name)) fail(`附件重複：${item.stored_name}`);
    const data = entries.get(item.entry);
    if (!data) fail(`缺少附件檔案：${item.original_name ?? item.stored_name}`);
    if (data.length !== item.size_bytes || sha256Hex(data) !== item.sha256) {
      fail(`附件「${item.original_name ?? item.stored_name}」與 manifest 的大小/SHA256 不一致`);
    }
    attachments.set(item.stored_name, data);
    expected.add(item.entry);
  }
  const missingNames = new Set();
  for (const item of missing) {
    if (typeof item?.stored_name !== 'string' || !item.stored_name) fail('缺檔清單含不合法的儲存檔名');
    if (attachments.has(item.stored_name) || missingNames.has(item.stored_name)) {
      fail(`附件同時列入存在與缺檔清單：${item.stored_name}`);
    }
    if (!['missing', 'corrupt', 'invalid'].includes(item.reason)) {
      fail(`缺檔原因不合法：${item.reason}`);
    }
    missingNames.add(item.stored_name);
  }
  for (const name of entries.keys()) {
    if (!expected.has(name)) fail(`含 manifest 未列出的檔案：${name}`);
  }
  return { manifest, dbData, attachments, missingAttachments: missing };
}

/**
 * 驗證備份 zip 包可還原（不丟錯）：條目上限（readZip）、manifest/附件 SHA、
 * DB integrity、manifest schema_version 與 DB 實際版本一致、附件紀錄與
 * manifest（存在＋缺檔）一致。供建立後驗證與自動備份把關共用。
 */
export function verifyBackupBundleFile(file) {
  let workDir = null;
  try {
    const bundle = readBackupBundle(readFileSync(file));
    workDir = mkdtempSync(join(tmpdir(), 'inventory-verify-bundle-'));
    const dbPath = join(workDir, 'inventory.db');
    writeFileSync(dbPath, bundle.dbData);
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

/** 備份檔是否為 zip 備份包（讀檔頭判斷；舊版 .db 回傳 false）。 */
export function isBundleFile(file) {
  if (!existsSync(file)) return false;
  const head = readFileSync(file).subarray(0, 4);
  return head[0] === 0x50 && head[1] === 0x4b;
}

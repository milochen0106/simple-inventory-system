// 備份包（Sprint 11 / F5）：DB + 附件打包 zip，含 manifest.json（SHA256 清單）。
// 格式：inventory.db（VACUUM INTO 快照）＋ attachments/<stored_name> ＋ manifest.json。
// 不依賴 db.mjs（schema 版本由呼叫端傳入），供 backup.mjs 與 db.mjs 遷移前備份共用。
// 舊版純 .db 備份仍可還原（見 backup.mjs restoreDb 向後相容路徑）。

import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from './errors.mjs';
import { createZip, readZip } from './zip.mjs';
import {
  attachmentsDir as defaultAttachmentsDir, isStoredName, readAttachmentFile, sha256Hex,
} from './attachment-store.mjs';

export const BACKUP_FORMAT = 'milo-erp-backup';
export const BACKUP_FORMAT_VERSION = 1;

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

/**
 * 產生備份 zip 至 dir，回傳檔案路徑。附件逐檔驗 SHA256 後才打包；
 * 任一附件遺失/損壞即中止備份（不產生看似成功、還原才發現缺檔的備份）。
 * 先寫暫存檔再 rename，避免中途失敗留下半成品備份。
 */
export function createBackupBundle(db, dir, {
  prefix = '進銷存-',
  attachmentsDir = defaultAttachmentsDir(),
  schemaVersion = null,
  now = new Date(),
} = {}) {
  mkdirSync(dir, { recursive: true });
  const rows = listAttachmentRows(db);
  const attachmentEntries = rows.map((row) => ({
    row,
    data: readAttachmentFile(attachmentsDir, row),
  }));

  const tmpDir = mkdtempSync(join(tmpdir(), 'inventory-backup-bundle-'));
  try {
    const dbSnapshot = join(tmpDir, 'inventory.db');
    db.prepare('VACUUM INTO ?').run(dbSnapshot);
    const dbData = readFileSync(dbSnapshot);
    const manifest = {
      format: BACKUP_FORMAT,
      format_version: BACKUP_FORMAT_VERSION,
      created_at: now.toISOString(),
      schema_version: schemaVersion,
      database: {
        entry: 'inventory.db',
        size_bytes: dbData.length,
        sha256: sha256Hex(dbData),
      },
      attachments: attachmentEntries.map(({ row, data }) => ({
        entry: `attachments/${row.stored_name}`,
        stored_name: row.stored_name,
        original_name: row.original_name,
        doc_type: row.doc_type,
        doc_id: row.doc_id,
        mime: row.mime,
        size_bytes: data.length,
        sha256: row.sha256,
      })),
    };
    const zip = createZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      { name: 'inventory.db', data: dbData },
      ...attachmentEntries.map(({ row, data }) => ({
        name: `attachments/${row.stored_name}`,
        data,
      })),
    ], { now });
    const file = join(dir, `${prefix}${backupTimestamp(now)}.zip`);
    const staging = `${file}.tmp-${process.pid}`;
    writeFileSync(staging, zip);
    renameSync(staging, file);
    return file;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 解析並完整驗證備份 zip：manifest 格式、條目集合與 manifest 完全一致（不多不少）、
 * DB 與每份附件的大小/SHA256 與 manifest 一致。任一不符丟 BAD_REQUEST，不回傳部分結果。
 * 回傳 { manifest, dbData, attachments: Map<stored_name, Buffer> }。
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
  for (const name of entries.keys()) {
    if (!expected.has(name)) fail(`含 manifest 未列出的檔案：${name}`);
  }
  return { manifest, dbData, attachments };
}

/** 備份檔是否為 zip 備份包（讀檔頭判斷；舊版 .db 回傳 false）。 */
export function isBundleFile(file) {
  if (!existsSync(file)) return false;
  const head = readFileSync(file).subarray(0, 4);
  return head[0] === 0x50 && head[1] === 0x4b;
}

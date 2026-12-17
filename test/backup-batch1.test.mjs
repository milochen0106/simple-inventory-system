// Batch1 C組（備份）回歸測試：
// 4) 還原 sqlite_sequence＋孤兒付款/附件防護＋還原原子性啟動對帳（part3 M4/N1）
// 9) 附件條目上限寫入端檢查＋備份後驗證對齊還原上限（M1/N7）、
//    單一附件遺失降級備份明示缺檔且遷移不擋（M3）、自動備份失敗重試（M5）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { backupBaseDir, openDb } from '../src/db.mjs';
import {
  autoBackupDue, backupDb, backupDbWithReport, getBackupSettings,
  reconcileAttachmentsOnStartup, restoreDb, runAutoBackup, verifyBackupFile,
} from '../src/backup.mjs';
import { MAX_BACKUP_ATTACHMENTS, readBackupBundle } from '../src/backup-bundle.mjs';
import { MAX_ZIP_ENTRIES, createZip, readZip } from '../src/zip.mjs';
import { attachmentsDir as defaultAttachmentsDir, sha256Hex } from '../src/attachment-store.mjs';

const PDF = Buffer.from('%PDF-1.4\n%batch1 backup test\n%%EOF\n');

function tmp() {
  return mkdtempSync(join(tmpdir(), 'inv-backup-batch1-'));
}

function setSetting(db, key, value) {
  db.prepare('insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
    .run(key, String(value));
}

/** 直接寫入附件紀錄（可選擇是否放實體檔），回傳 stored_name。 */
function insertAttachment(db, attDir, { docType = 'sale', docId = 1, originalName, withFile = true, data = PDF }) {
  const storedName = `${docType}-${docId}-${randomUUID()}.pdf`;
  db.prepare(`insert into attachments (doc_type, doc_id, original_name, stored_name, mime, size_bytes, sha256)
              values (?, ?, ?, ?, 'application/pdf', ?, ?)`)
    .run(docType, docId, originalName, storedName, data.length, sha256Hex(data));
  if (withFile) {
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, storedName), data);
  }
  return storedName;
}

function seqOf(db, table) {
  return Number(db.prepare('select seq from sqlite_sequence where name = ?').get(table)?.seq ?? 0);
}

test('C4: restore carries sqlite_sequence; orphan payment/attachment ids are never reused', () => {
  const dir = tmp();
  const attA = join(dir, 'att-a');
  const attB = join(dir, 'att-b');
  const source = openDb();
  source.prepare("insert into suppliers (id, name) values (1, '供應商甲')").run();
  source.prepare("insert into purchases (id, doc_no, supplier_id, date, total_twd) values (100, 'P-100', 1, '2026-12-01', 5000)").run();
  source.prepare("insert into payments (doc_type, doc_id, amount_twd, paid_date) values ('purchase', 100, 5000, '2026-12-02')").run();
  insertAttachment(source, attA, { docType: 'purchase', docId: 100, originalName: '孤兒發票.pdf' });
  // 單據刪除後付款與附件紀錄保留（多型指向、無 FK）；再把 sequence 人為壓低，
  // 模擬來源 seq 遺失——還原仍須以孤兒指向為下限，不得讓新單繼承。
  source.prepare('delete from purchases where id = 100').run();
  source.prepare("update sqlite_sequence set seq = 1 where name = 'purchases'").run();
  // 無孤兒指向的已刪 id：靠來源 sequence 本身防重用。
  source.prepare("insert into products (id, name) values (100, '已刪商品')").run();
  source.prepare('delete from products where id = 100').run();

  const file = backupDb(source, join(dir, 'backups'), { attachmentsDir: attA });
  const target = openDb();
  mkdirSync(attB, { recursive: true });
  restoreDb(target, file, join(dir, 'backups-b'), { attachmentsDir: attB });

  assert.ok(seqOf(target, 'purchases') >= 100, `purchases seq 應 >= 100，實際 ${seqOf(target, 'purchases')}`);
  assert.ok(seqOf(target, 'products') >= 100, `products seq 應 >= 100，實際 ${seqOf(target, 'products')}`);
  const inserted = target.prepare(
    "insert into purchases (doc_no, supplier_id, date, total_twd) values ('P-NEW', 1, '2026-12-03', 7000)",
  ).run();
  assert.ok(Number(inserted.lastInsertRowid) > 100, '新進貨 id 不可重用已刪單據 100');
  assert.equal(
    target.prepare('select count(*) c from payments where doc_type = ? and doc_id = ?')
      .get('purchase', Number(inserted.lastInsertRowid)).c,
    0, '新單據不可繼承孤兒付款',
  );
  assert.equal(
    target.prepare('select count(*) c from attachments where doc_type = ? and doc_id = ?')
      .get('purchase', Number(inserted.lastInsertRowid)).c,
    0, '新單據不可繼承孤兒附件',
  );
  const product = target.prepare("insert into products (name) values ('新商品')").run();
  assert.ok(Number(product.lastInsertRowid) > 100, '新商品 id 不可重用已刪商品 100');
  target.close();
  source.close();
  rmSync(dir, { recursive: true, force: true });
});

test('C4: startup (openDb/migrate) raises sequence floors above orphan references', () => {
  const dir = tmp();
  const file = join(dir, 'inventory.db');
  const db = openDb(file);
  db.prepare("insert into payments (doc_type, doc_id, amount_twd, paid_date) values ('purchase', 77, 100, '2026-12-01')").run();
  db.prepare(`insert into statements (type, party_id, period_start, period_end, label)
              values ('supplier', 66, '2026-12-01', '2026-12-31', '2026-12')`).run();
  db.prepare("insert into suppliers (id, name) values (1, '供應商甲')").run();
  db.prepare("update sqlite_sequence set seq = 1 where name in ('purchases', 'suppliers')").run();
  db.close();

  const reopened = openDb(file);
  assert.ok(seqOf(reopened, 'purchases') >= 77, `purchases seq 應 >= 77，實際 ${seqOf(reopened, 'purchases')}`);
  assert.ok(seqOf(reopened, 'suppliers') >= 66, `suppliers seq 應 >= 66，實際 ${seqOf(reopened, 'suppliers')}`);
  reopened.close();
  rmSync(dir, { recursive: true, force: true });
});

test('C4/N1: crash after DB commit, before attachment swap — startup reconciliation completes the swap', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const source = openDb();
  const newStored = insertAttachment(source, join(dir, 'att-src'), { originalName: '新附件.pdf' });
  const file = backupDb(source, join(dir, 'backups'), { attachmentsDir: join(dir, 'att-src') });

  const target = openDb();
  const oldStored = insertAttachment(target, attDir, { originalName: '舊附件.pdf' });
  assert.throws(
    () => restoreDb(target, file, join(dir, 'backups-b'), {
      attachmentsDir: attDir, faultInjection: 'after-db-commit',
    }),
    /模擬崩潰/,
  );
  // 崩潰後狀態：DB 已是新資料、附件目錄仍是舊的、staging/marker 殘留。
  assert.deepEqual(target.prepare('select stored_name from attachments').all().map((r) => r.stored_name), [newStored]);
  assert.ok(existsSync(join(attDir, oldStored)));
  assert.ok(readdirSync(dir).some((n) => n.startsWith('.attachments-restore-')), '應殘留 staging 目錄');

  const report = reconcileAttachmentsOnStartup(target, { attachmentsDir: attDir });
  assert.equal(report.status, 'completed-restore');
  assert.ok(existsSync(join(attDir, newStored)), '對帳後附件目錄應切換為還原內容');
  assert.ok(!existsSync(join(attDir, oldStored)), '舊附件應已清除');
  assert.ok(!readdirSync(dir).some((n) => n.startsWith('.attachments-')), '不應殘留 staging/trash/marker');
  target.close();
  source.close();
  rmSync(dir, { recursive: true, force: true });
});

test('C4/N1: crash before DB commit — startup reconciliation rolls staging back, old data intact', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const source = openDb();
  insertAttachment(source, join(dir, 'att-src'), { originalName: '新附件.pdf' });
  const file = backupDb(source, join(dir, 'backups'), { attachmentsDir: join(dir, 'att-src') });

  const target = openDb();
  const oldStored = insertAttachment(target, attDir, { originalName: '舊附件.pdf' });
  assert.throws(
    () => restoreDb(target, file, join(dir, 'backups-b'), {
      attachmentsDir: attDir, faultInjection: 'after-marker',
    }),
    /模擬崩潰/,
  );
  assert.deepEqual(target.prepare('select stored_name from attachments').all().map((r) => r.stored_name), [oldStored]);

  const report = reconcileAttachmentsOnStartup(target, { attachmentsDir: attDir });
  assert.equal(report.status, 'rolled-back');
  assert.ok(existsSync(join(attDir, oldStored)), '舊附件應完整保留');
  assert.ok(!readdirSync(dir).some((n) => n.startsWith('.attachments-')), '不應殘留 staging/trash/marker');
  target.close();
  source.close();
  rmSync(dir, { recursive: true, force: true });
});

test('C4/N1: legacy orphan dirs (no marker) are reconciled against DB attachment rows', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const stored = insertAttachment(db, join(dir, 'seed-att'), { originalName: '附件.pdf' });

  // (a) 附件目錄不存在、孤兒 .attachments-old-* 含 DB 指向的檔案 → 回復為正式目錄。
  const orphanOld = join(dir, `.attachments-old-${randomUUID()}`);
  mkdirSync(orphanOld, { recursive: true });
  writeFileSync(join(orphanOld, stored), PDF);
  let report = reconcileAttachmentsOnStartup(db, { attachmentsDir: attDir });
  assert.equal(report.status, 'recovered-orphan');
  assert.ok(existsSync(join(attDir, stored)));

  // (b) DB 已還原但目錄是舊內容、孤兒 .attachments-restore-* 含 DB 檔案 → 切換進來。
  const stored2 = insertAttachment(db, join(dir, 'seed-att2'), { originalName: '附件2.pdf' });
  db.prepare('delete from attachments where stored_name = ?').run(stored);
  const orphanRestore = join(dir, `.attachments-restore-${randomUUID()}`);
  mkdirSync(orphanRestore, { recursive: true });
  writeFileSync(join(orphanRestore, stored2), PDF);
  report = reconcileAttachmentsOnStartup(db, { attachmentsDir: attDir });
  assert.equal(report.status, 'recovered-orphan');
  assert.ok(existsSync(join(attDir, stored2)));
  assert.ok(!existsSync(join(attDir, stored)));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('C9/M1: zip write side enforces the same entry limit as the restore read side', () => {
  assert.equal(MAX_ZIP_ENTRIES, 10000);
  assert.equal(MAX_BACKUP_ATTACHMENTS, MAX_ZIP_ENTRIES - 2);
  const entries = Array.from({ length: MAX_ZIP_ENTRIES }, (_, i) => ({
    name: `f-${i}.txt`, data: Buffer.from('x'),
  }));
  assert.equal(readZip(createZip(entries)).size, MAX_ZIP_ENTRIES);
  assert.throws(
    () => createZip([...entries, { name: 'one-too-many.txt', data: Buffer.from('x') }]),
    /條目數.*超過上限/,
  );
});

test('C9/M1: backup with 9,999 present attachments fails loudly and leaves no unrestorable file', () => {
  // 9,999 個實體檔在 tmpfs 上占數十 MB，改放 repo 內暫存避免擠爆 /tmp。
  const dir = mkdtempSync(join(import.meta.dirname, '..', 'tmp-backup-batch1-limit-'));
  try {
  const attDir = join(dir, 'attachments');
  mkdirSync(attDir, { recursive: true });
  const db = openDb();
  const insert = db.prepare(`insert into attachments (doc_type, doc_id, original_name, stored_name, mime, size_bytes, sha256)
                             values ('sale', 1, ?, ?, 'application/pdf', ?, ?)`);
  const sha = sha256Hex(PDF);
  db.exec('begin');
  for (let i = 0; i < MAX_BACKUP_ATTACHMENTS + 1; i++) {
    const storedName = `sale-1-${randomUUID()}.pdf`;
    insert.run(`附件-${i}.pdf`, storedName, PDF.length, sha);
    writeFileSync(join(attDir, storedName), PDF);
  }
  db.exec('commit');
  const backupDir = join(dir, 'backups');
  assert.throws(
    () => backupDb(db, backupDir, { attachmentsDir: attDir }),
    /附件.*超過.*上限|上限.*附件/,
  );
  assert.deepEqual(
    existsSync(backupDir) ? readdirSync(backupDir).filter((n) => n.endsWith('.zip')) : [],
    [], '超限時不可留下看似成功的備份檔',
  );
  db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C9/M3: missing/corrupt attachment degrades backup with explicit missing list; degraded bundle restores', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const present = insertAttachment(db, attDir, { originalName: '存在.pdf' });
  insertAttachment(db, attDir, { originalName: '遺失發票.pdf', withFile: false });
  const corrupt = insertAttachment(db, attDir, { originalName: '損壞.pdf' });
  writeFileSync(join(attDir, corrupt), Buffer.from('%PDF-1.4\n%tampered content!\n%%EOF\n'));

  const report = backupDbWithReport(db, join(dir, 'backups'), { attachmentsDir: attDir });
  assert.equal(report.degraded, true);
  assert.deepEqual(
    report.missing_attachments.map((m) => [m.original_name, m.reason]).sort(),
    [['損壞.pdf', 'corrupt'], ['遺失發票.pdf', 'missing']],
  );
  assert.match(report.warning, /遺失發票\.pdf/);
  assert.equal(verifyBackupFile(report.path), true, '降級備份須通過備份後驗證（可還原）');
  const bundle = readBackupBundle(readFileSync(report.path));
  assert.equal(bundle.manifest.degraded, true);
  assert.equal(bundle.manifest.attachments.length, 1);
  assert.equal(bundle.manifest.missing_attachments.length, 2);

  const target = openDb();
  const attB = join(dir, 'att-b');
  mkdirSync(attB, { recursive: true });
  const result = restoreDb(target, report.path, join(dir, 'backups-b'), { attachmentsDir: attB });
  assert.equal(result.attachments_restored, 1);
  assert.deepEqual(
    result.missing_attachments.map((m) => m.original_name).sort(),
    ['損壞.pdf', '遺失發票.pdf'],
  );
  assert.ok(existsSync(join(attB, present)), '存在的附件應還原');
  assert.equal(target.prepare('select count(*) c from attachments').get().c, 3, '附件紀錄（含缺檔）應保留');
  const audit = target.prepare("select note from audit_log where action = 'restore' order by id desc").get();
  assert.match(audit.note, /遺失發票\.pdf/, '稽核須明示缺檔');
  target.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('C9/M3: single missing attachment does not block migration; pre-migration backup is degraded', () => {
  const dir = tmp();
  const file = join(dir, 'inventory.db');
  const originalName = `遷移缺檔-${randomUUID()}.pdf`;
  const db = openDb(file);
  insertAttachment(db, defaultAttachmentsDir(), { originalName, withFile: false });
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 14');
  raw.close();

  const backupsDir = join(backupBaseDir(), 'backups');
  const before = new Set(existsSync(backupsDir) ? readdirSync(backupsDir) : []);
  const reopened = openDb(file); // 遷移 v14→v15 不可被缺檔擋住
  assert.equal(Number(reopened.prepare('PRAGMA user_version').get().user_version), 15);
  assert.equal(
    reopened.prepare('select count(*) c from attachments where original_name = ?').get(originalName).c, 1,
  );
  reopened.close();

  const created = (existsSync(backupsDir) ? readdirSync(backupsDir) : [])
    .filter((n) => !before.has(n) && n.endsWith('.zip'));
  const degraded = created
    .map((n) => join(backupsDir, n))
    .find((p) => {
      try {
        return readBackupBundle(readFileSync(p)).manifest.missing_attachments
          ?.some((m) => m.original_name === originalName);
      } catch { return false; }
    });
  assert.ok(degraded, '遷移前備份應為明示缺檔的降級備份');
  assert.equal(verifyBackupFile(degraded), true);
  rmSync(dir, { recursive: true, force: true });
});

test('C9/N7: verifyBackupFile rejects a pure .db that carries attachment rows (unrestorable)', () => {
  const dir = tmp();
  const db = openDb();
  insertAttachment(db, join(dir, 'att'), { originalName: '附件.pdf' });
  const pureDb = join(dir, 'pure.db');
  db.prepare('VACUUM INTO ?').run(pureDb);
  assert.equal(verifyBackupFile(pureDb), false);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('C9/M5: auto backup failure retries after ~1h, not 24h; last success time preserved', () => {
  const dir = tmp();
  const db = openDb();
  const blocker = join(dir, 'not-a-dir');
  writeFileSync(blocker, 'x');
  setSetting(db, 'backup_dir', blocker);
  setSetting(db, 'last_auto_backup_at', '2026-12-10T00:00:00.000Z');
  setSetting(db, 'last_auto_backup_status', 'ok');

  const now = new Date('2026-12-17T00:00:00.000Z');
  const result = runAutoBackup(db, { now, attachmentsDir: join(dir, 'att') });
  assert.ok(result.error);
  const cfg = getBackupSettings(db);
  assert.equal(cfg.last_auto_backup_status, 'error');
  assert.equal(cfg.last_auto_backup_at, '2026-12-10T00:00:00.000Z', '失敗不可覆寫上次成功時間');
  assert.equal(cfg.last_auto_backup_attempt_at, now.toISOString());
  assert.equal(autoBackupDue(db, new Date(now.getTime() + 30 * 60 * 1000)), false, '30 分鐘內不重試（避免狂打）');
  assert.equal(autoBackupDue(db, new Date(now.getTime() + 61 * 60 * 1000)), true, '約 1 小時後應重試');
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('C9/M5: partial auto backup (secondary fails / degraded) also retries after ~1h; success waits 24h', () => {
  const dir = tmp();
  const db = openDb();
  const blocker = join(dir, 'not-a-dir');
  writeFileSync(blocker, 'x');
  setSetting(db, 'backup_dir', join(dir, 'auto'));
  setSetting(db, 'backup_secondary_dir', blocker);
  setSetting(db, 'backup_keep', '1');
  mkdirSync(join(dir, 'auto'), { recursive: true });
  const oldGood = join(dir, 'auto', '進銷存-auto-20261201-000000-000.zip');
  writeFileSync(oldGood, 'old-good-backup');
  const now = new Date('2026-12-17T00:00:00.000Z');
  const partial = runAutoBackup(db, { now, attachmentsDir: join(dir, 'att') });
  assert.ok(partial.path, '主備份應成功');
  assert.ok(partial.error, '異地失敗應回報');
  assert.ok(existsSync(oldGood), 'partial 不可 prune 掉事故前的完整備份');
  assert.equal(getBackupSettings(db).last_auto_backup_status, 'partial');
  assert.equal(autoBackupDue(db, new Date(now.getTime() + 61 * 60 * 1000)), true);

  // 降級備份（附件缺檔）同樣 partial + 1 小時重試，且備份檔本身可還原。
  setSetting(db, 'backup_secondary_dir', '');
  insertAttachment(db, join(dir, 'att'), { originalName: '缺檔.pdf', withFile: false });
  const later = new Date(now.getTime() + 2 * 60 * 60 * 1000);
  const degraded = runAutoBackup(db, { now: later, attachmentsDir: join(dir, 'att') });
  assert.ok(degraded.path);
  assert.match(degraded.error, /缺檔\.pdf/);
  assert.equal(verifyBackupFile(degraded.path), true);
  assert.equal(getBackupSettings(db).last_auto_backup_status, 'partial');
  assert.equal(autoBackupDue(db, new Date(later.getTime() + 61 * 60 * 1000)), true);

  // 完整成功：24 小時內不重複。
  const db2 = openDb();
  setSetting(db2, 'backup_dir', join(dir, 'auto2'));
  const ok = runAutoBackup(db2, { now, attachmentsDir: join(dir, 'att2') });
  assert.equal(ok.error, null);
  assert.equal(autoBackupDue(db2, new Date(now.getTime() + 23 * 60 * 60 * 1000)), false);
  assert.equal(autoBackupDue(db2, new Date(now.getTime() + 25 * 60 * 60 * 1000)), true);
  db2.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

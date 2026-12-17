// Batch2 C組（備份一致性與記憶體）回歸測試：
// M2 跨程序備份一致性（先 VACUUM INTO 快照、再由快照讀附件清單；所有路徑事後驗證）、
// M-5/N8 備份建立/還原/驗證串流化（逐檔寫入/解壓、逐檔 SHA、上限一致）、
// M-6 附件一致性（上傳 fsync、刪檔失敗不推翻已提交結果、啟動掃孤兒）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  rmSync, truncateSync, utimesSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { openDb } from '../src/db.mjs';
import {
  backupDb, pruneBackups, restoreDb, verifyBackupFile,
} from '../src/backup.mjs';
import { createBackupBundleWithReport, readBackupBundle } from '../src/backup-bundle.mjs';
import { attachmentsDir as defaultAttachmentsDir, sha256Hex } from '../src/attachment-store.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createPurchase, deletePurchase } from '../src/repo/purchases.mjs';
import { createAttachment, deleteAttachment } from '../src/repo/attachments.mjs';

const PDF = Buffer.from('%PDF-1.4\n%batch2 backup test\n%%EOF\n');

function tmp() {
  return mkdtempSync(join(tmpdir(), 'inv-backup-batch2-'));
}

function insertAttachment(db, attDir, { docType = 'sale', docId = 1, originalName, data = PDF }) {
  const storedName = `${docType}-${docId}-${randomUUID()}.pdf`;
  db.prepare(`insert into attachments (doc_type, doc_id, original_name, stored_name, mime, size_bytes, sha256)
              values (?, ?, ?, ?, 'application/pdf', ?, ?)`)
    .run(docType, docId, originalName, storedName, data.length, sha256Hex(data));
  mkdirSync(attDir, { recursive: true });
  writeFileSync(join(attDir, storedName), data);
  return storedName;
}

test('M2: snapshot first — attachment uploaded by another process during backup is excluded, backup stays consistent', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  insertAttachment(db, attDir, { originalName: '原有.pdf' });
  let hookCalled = false;
  const report = createBackupBundleWithReport(db, join(dir, 'backups'), {
    attachmentsDir: attDir,
    hooks: {
      // 模擬另一程序在快照後、打包前上傳新附件（DB 列＋實體檔）。
      afterSnapshot: () => {
        hookCalled = true;
        insertAttachment(db, attDir, { originalName: '備份中新增.pdf' });
      },
    },
  });
  assert.equal(hookCalled, true, 'afterSnapshot hook 應在 VACUUM INTO 後被呼叫');
  assert.equal(db.prepare('select count(*) c from attachments').get().c, 2, '即時 DB 已有 2 份');
  assert.equal(report.degraded, false);
  const bundle = readBackupBundle(readFileSync(report.path));
  assert.equal(bundle.manifest.attachments.length, 1, 'manifest 只含快照時點的附件');
  assert.equal(verifyBackupFile(report.path), true, '備份必須可還原（manifest 與快照 DB 一致）');

  const target = openDb();
  const attB = join(dir, 'att-b');
  mkdirSync(attB, { recursive: true });
  const restored = restoreDb(target, report.path, join(dir, 'backups-b'), { attachmentsDir: attB });
  assert.equal(restored.attachments_restored, 1);
  assert.equal(target.prepare('select count(*) c from attachments').get().c, 1);
  target.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('M2: attachment deleted by another process after snapshot becomes loud degraded backup, not silent inconsistency', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const stored = insertAttachment(db, attDir, { originalName: '將被刪.pdf' });
  const report = createBackupBundleWithReport(db, join(dir, 'backups'), {
    attachmentsDir: attDir,
    hooks: {
      afterSnapshot: () => { rmSync(join(attDir, stored), { force: true }); },
    },
  });
  assert.equal(report.degraded, true, '快照後實體檔被刪應降級明示');
  assert.equal(report.missing_attachments.length, 1);
  assert.match(report.warning, /降級備份/);
  assert.equal(verifyBackupFile(report.path), true, '降級包仍須可還原');
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('M2: prune never deletes the just-created backup (excludePaths)', () => {
  const dir = tmp();
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  const fresh = join(backupDir, '進銷存-20261217-120000-000.zip');
  writeFileSync(fresh, 'fresh');
  // 預置未來 mtime 的舊備份，模擬時鐘偏移使剛建備份排序最後。
  for (let i = 0; i < 7; i++) {
    const p = join(backupDir, `進銷存-2026121${i}-120000-000.zip`);
    writeFileSync(p, 'old');
    const future = new Date(Date.now() + (i + 1) * 60_000);
    utimesSync(p, future, future);
  }
  pruneBackups(backupDir, 7, { excludePaths: [fresh] });
  assert.equal(existsSync(fresh), true, '剛建立的備份不可被 prune 刪掉');
  rmSync(dir, { recursive: true, force: true });
});

test('M-5: streaming zip write/read roundtrip incl. large store entry with data descriptor', async () => {
  const zip = await import('../src/zip.mjs');
  assert.equal(typeof zip.writeZipFile, 'function', 'zip 應提供串流寫檔 writeZipFile');
  assert.equal(typeof zip.processZipFile, 'function', 'zip 應提供串流讀取 processZipFile');
  const dir = tmp();
  const bigPath = join(dir, 'big.bin');
  // 超過 deflate 上限的大檔走 store 串流＋data descriptor；內容以重複區塊產生並算 SHA。
  const size = zip.ZIP_DEFLATE_MAX_BYTES + 1024 * 1024;
  const block = Buffer.alloc(1024 * 1024, 0x5a);
  const hash = createHash('sha256');
  const fd = openSync(bigPath, 'w');
  for (let written = 0; written < size; written += block.length) {
    const chunk = block.subarray(0, Math.min(block.length, size - written));
    writeSync(fd, chunk);
    hash.update(chunk);
  }
  closeSync(fd);
  const expectedSha = hash.digest('hex');

  const zipPath = join(dir, 'out.zip');
  zip.writeZipFile(zipPath, [
    { name: 'manifest.json', data: Buffer.from('{"ok":true}') },
    { name: 'attachments/big.bin', filePath: bigPath },
    { name: 'small.txt', data: Buffer.from('hello') },
  ]);
  const seen = new Map();
  zip.processZipFile(zipPath, (meta, readChunks) => {
    const h = createHash('sha256');
    let bytes = 0;
    readChunks((chunk) => { h.update(chunk); bytes += chunk.length; });
    seen.set(meta.name, { bytes, sha256: h.digest('hex') });
  });
  assert.equal(seen.get('attachments/big.bin').bytes, size);
  assert.equal(seen.get('attachments/big.bin').sha256, expectedSha);
  assert.equal(seen.get('small.txt').bytes, 5);
  // 舊版 buffer 讀取器也必須讀得懂新格式（data descriptor）。
  const legacy = zip.readZip(readFileSync(zipPath));
  assert.equal(legacy.get('attachments/big.bin').length, size);
  assert.equal(createHash('sha256').update(legacy.get('attachments/big.bin')).digest('hex'), expectedSha);
  rmSync(dir, { recursive: true, force: true });
});

test('M-5: readBackupBundleFile streams extraction to disk and validates manifest/SHA', async () => {
  const bundleMod = await import('../src/backup-bundle.mjs');
  assert.equal(typeof bundleMod.readBackupBundleFile, 'function');
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  insertAttachment(db, attDir, { originalName: '甲.pdf' });
  insertAttachment(db, attDir, { originalName: '乙.pdf' });
  const file = backupDb(db, join(dir, 'backups'), { attachmentsDir: attDir });
  const extractDir = join(dir, 'extract');
  const dbOut = join(dir, 'source.db');
  const result = bundleMod.readBackupBundleFile(file, {
    extractAttachmentsTo: extractDir,
    dbOutPath: dbOut,
  });
  assert.equal(result.manifest.attachments.length, 2);
  assert.equal(result.attachmentNames.length, 2);
  assert.equal(readdirSync(extractDir).length, 2);
  assert.equal(existsSync(dbOut), true);
  for (const name of result.attachmentNames) {
    assert.deepEqual(readFileSync(join(extractDir, name)), PDF);
  }
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('M-5/N8: restore size limit is single-sourced and enforced before reading the file', async () => {
  const backupMod = await import('../src/backup.mjs');
  assert.equal(backupMod.MAX_RESTORE_BYTES, 2 * 1024 * 1024 * 1024,
    '還原上限應與 zip 解壓總量上限（2 GiB）一致且單一來源');
  const dir = tmp();
  const huge = join(dir, 'huge.zip');
  writeFileSync(huge, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  truncateSync(huge, backupMod.MAX_RESTORE_BYTES + 1); // sparse，不實際佔磁碟
  const db = openDb();
  assert.throws(
    () => restoreDb(db, huge, join(dir, 'backups'), { attachmentsDir: join(dir, 'att') }),
    (err) => err.code === 'PAYLOAD_TOO_LARGE' && /2 GiB/.test(err.message),
  );
  assert.equal(verifyBackupFile(huge), false, '超過還原上限的檔案驗證應為 false');
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('M-6: deleteAttachment file-removal failure keeps committed result, returns warning + pending cleanup', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商丙' });
  const part = createProduct(db, { name: 'C油封' });
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0,
    items: [{ product_id: part, qty: 5, unit_price_twd: 1000 }],
  });
  const created = createAttachment(db, {
    docType: 'purchase', docId: purchase.id, filename: '發票.pdf',
    data: PDF, user: { username: 'op' }, attachmentsDir: attDir,
  });
  const stored = db.prepare('select stored_name from attachments where id = ?').get(created.id).stored_name;
  // 模擬 Windows 檔案被鎖定：以非空目錄佔據實體檔路徑，unlink 必失敗。
  rmSync(join(attDir, stored));
  mkdirSync(join(attDir, stored));
  writeFileSync(join(attDir, stored, 'lock'), 'x');

  const result = deleteAttachment(db, created.id, { attachmentsDir: attDir });
  assert.equal(result.ok, true, 'DB 已提交，刪除應回成功');
  assert.match(result.warning ?? '', /實體檔.*刪除失敗|待清理/);
  assert.deepEqual(result.pending_cleanup, [stored]);
  assert.equal(db.prepare('select count(*) c from attachments').get().c, 0, '紀錄已刪');
  const audit = db.prepare(
    "select note from audit_log where table_name = 'attachments' order by id desc limit 1",
  ).get();
  assert.match(audit.note, /待清理|刪除失敗/, '待清理清單須留稽核');
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('M-6: deletePurchase attachment file-removal failure keeps committed result with warning', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商丁' });
  const part = createProduct(db, { name: 'D油封' });
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0,
    items: [{ product_id: part, qty: 5, unit_price_twd: 1000 }],
  });
  const created = createAttachment(db, {
    docType: 'purchase', docId: purchase.id, filename: '發票.pdf',
    data: PDF, user: { username: 'op' }, attachmentsDir: attDir,
  });
  const stored = db.prepare('select stored_name from attachments where id = ?').get(created.id).stored_name;
  rmSync(join(attDir, stored));
  mkdirSync(join(attDir, stored));
  writeFileSync(join(attDir, stored, 'lock'), 'x');

  const result = deletePurchase(db, purchase.id, { attachmentsDir: attDir });
  assert.equal(result?.ok, true);
  assert.match(result.warning ?? '', /實體檔.*刪除失敗|待清理/);
  assert.deepEqual(result.pending_cleanup, [stored]);
  assert.equal(db.prepare('select count(*) c from purchases where id = ?').get(purchase.id).c, 0,
    '單據已刪除（已提交結果不推翻）');
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('M-6: startup orphan sweep removes only system-named files without DB rows', async () => {
  const backupMod = await import('../src/backup.mjs');
  assert.equal(typeof backupMod.sweepOrphanAttachmentsOnStartup, 'function');
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  mkdirSync(attDir, { recursive: true });
  const db = openDb();
  const known = insertAttachment(db, attDir, { originalName: '有紀錄.pdf' });
  const orphan = `sale-9-${randomUUID()}.pdf`;
  const recentOrphan = `sale-10-${randomUUID()}.pdf`;
  const uploadTmp = `.upload-sale-11-${randomUUID()}.pdf.tmp`;
  writeFileSync(join(attDir, orphan), PDF);
  writeFileSync(join(attDir, recentOrphan), PDF);
  writeFileSync(join(attDir, uploadTmp), PDF);
  writeFileSync(join(attDir, '使用者放的檔案.txt'), 'keep');
  writeFileSync(join(attDir, 'random.pdf'), PDF);
  const old = new Date(Date.now() - 10 * 60_000);
  for (const name of [known, orphan, uploadTmp, '使用者放的檔案.txt', 'random.pdf']) {
    utimesSync(join(attDir, name), old, old);
  }
  // recentOrphan 保持新 mtime：可能是另一程序上傳中（rename 後 DB 未提交），不可刪。

  const result = backupMod.sweepOrphanAttachmentsOnStartup(db, { attachmentsDir: attDir });
  assert.equal(existsSync(join(attDir, orphan)), false, '無紀錄的系統命名孤兒應清除');
  assert.equal(existsSync(join(attDir, uploadTmp)), false, '上傳暫存殘留應清除');
  assert.equal(existsSync(join(attDir, known)), true, '有 DB 紀錄者保留');
  assert.equal(existsSync(join(attDir, recentOrphan)), true, '剛建立的檔案可能是上傳中，保留');
  assert.equal(existsSync(join(attDir, '使用者放的檔案.txt')), true, '非系統命名保留');
  assert.equal(existsSync(join(attDir, 'random.pdf')), true, '非系統命名保留');
  assert.ok(result.removed.includes(orphan));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('M-6: upload writes file durably and leaves no staging residue', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商戊' });
  const part = createProduct(db, { name: 'E油封' });
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0,
    items: [{ product_id: part, qty: 5, unit_price_twd: 1000 }],
  });
  const created = createAttachment(db, {
    docType: 'purchase', docId: purchase.id, filename: '發票.pdf',
    data: PDF, user: { username: 'op' }, attachmentsDir: attDir,
  });
  const files = readdirSync(attDir);
  assert.equal(files.length, 1);
  assert.ok(!files[0].startsWith('.upload-'), '不可留上傳暫存檔');
  assert.deepEqual(readFileSync(join(attDir, files[0])), PDF);
  assert.equal(created.sha256, sha256Hex(PDF));
  void defaultAttachmentsDir;
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

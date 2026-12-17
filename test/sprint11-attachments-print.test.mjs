// Sprint 11 驗收測試（F5）：單據附件＋出貨單/進貨單列印＋備份 zip 包。
// 覆蓋：上傳/下載權限（reader 完全不可見）、類型/MIME/magic/大小限制、路徑穿越防護、
// 刪除限 admin 留稽核、備份還原含附件 SHA256 一致、舊 .db 向後相容、竄改拒絕、
// 列印內容白名單（不含成本）、schema v12→v13 遷移。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase, deletePurchase } from '../src/repo/purchases.mjs';
import { createSale } from '../src/repo/sales.mjs';
import { createReturn } from '../src/repo/returns.mjs';
import {
  createAttachment, deleteAttachment, downloadAttachment, listAttachments,
} from '../src/repo/attachments.mjs';
import { purchasePrintDocument, salePrintDocument } from '../src/repo/print.mjs';
import { backupDb, resetDb, restoreDb, runAutoBackup, verifyBackupFile } from '../src/backup.mjs';
import { readBackupBundle } from '../src/backup-bundle.mjs';
import { createZip, readZip } from '../src/zip.mjs';
import {
  MAX_ATTACHMENT_BYTES, sanitizeOriginalName, sha256Hex, validateAttachmentUpload,
} from '../src/attachment-store.mjs';
import { startServer } from '../server.mjs';
import { login, setupAdmin, downgradeUnitCostColumns } from './auth-helper.mjs';

const PDF = Buffer.from('%PDF-1.4\n%test invoice scan\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-body'),
]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake-jpg-body')]);

function tmp() {
  return mkdtempSync(join(tmpdir(), 'inv-sprint11-'));
}

/** 基本單據：進貨（成本 10000 分/個）＋ set 銷貨＋退貨。 */
function setupDocs(db) {
  const supplierId = createParty(db, 'supplier', { name: '供應商甲', tax_id: '12345675' });
  const customerId = createParty(db, 'customer', { name: '客戶甲', tax_id: '12345675' });
  const part = createProduct(db, { name: 'A油封', sku: 'A-001', default_sale_price_twd: 12000 });
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0.05,
    customs_duty_twd: 77700, freight_twd: 88800,
    items: [{ product_id: part, qty: 20, unit_price_twd: 10000 }],
  });
  const setId = createProduct(db, {
    name: '尾舉 set', product_type: 'set', default_sale_price_twd: 50000,
    components: [{ component_product_id: part, qty_per_set: 2 }],
  });
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0.05, note: '出貨備註',
    items: [{ product_id: setId, qty: 3, price_unit: 'set', unit_price_twd: 50000 }],
  });
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-05',
    original_doc_id: sale.id, settlement: 'pending',
    items: [{ product_id: setId, qty: 1, price_unit: 'set', unit_price_twd: 50000 }],
  });
  return { supplierId, customerId, part, setId, purchase, sale, ret };
}

test('F5-T1: upload validation — ext/mime/magic/size/name sanitization', () => {
  assert.equal(validateAttachmentUpload({ filename: '發票.pdf', contentType: 'application/pdf', data: PDF }).mime, 'application/pdf');
  assert.equal(validateAttachmentUpload({ filename: 'a.JPEG', contentType: 'image/jpeg', data: JPG }).ext, '.jpg');
  assert.equal(validateAttachmentUpload({ filename: 'a.png', contentType: '', data: PNG }).mime, 'image/png');
  // 不支援副檔名
  assert.throws(() => validateAttachmentUpload({ filename: 'a.exe', contentType: '', data: PDF }), /僅支援 PDF、JPG、PNG/);
  assert.throws(() => validateAttachmentUpload({ filename: 'noext', contentType: '', data: PDF }), /僅支援/);
  // MIME 與副檔名不一致
  assert.throws(
    () => validateAttachmentUpload({ filename: 'a.pdf', contentType: 'image/png', data: PDF }),
    /宣告類型.*不一致/,
  );
  // magic 不符（假 PDF）
  assert.throws(
    () => validateAttachmentUpload({ filename: 'a.pdf', contentType: 'application/pdf', data: Buffer.from('not a pdf') }),
    /內容與副檔名.*不符/,
  );
  assert.throws(
    () => validateAttachmentUpload({ filename: 'a.jpg', contentType: 'image/jpeg', data: PNG }),
    /不符/,
  );
  // 空檔與超限
  assert.throws(() => validateAttachmentUpload({ filename: 'a.pdf', data: Buffer.alloc(0) }), /空的/);
  const big = Buffer.concat([PDF, Buffer.alloc(MAX_ATTACHMENT_BYTES)]);
  assert.throws(
    () => validateAttachmentUpload({ filename: 'a.pdf', data: big }),
    (err) => err.code === 'PAYLOAD_TOO_LARGE',
  );
  // 檔名消毒：穿越路徑只留 basename
  assert.equal(sanitizeOriginalName('../../etc/發票.pdf'), '發票.pdf');
  assert.equal(sanitizeOriginalName('..\\..\\evil.png'), 'evil.png');
  assert.equal(sanitizeOriginalName('/abs/path/a.jpg'), 'a.jpg');
});

test('F5-T2: attachment lifecycle — create/list/download/delete + audit + doc cascade', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const { purchase, sale } = setupDocs(db);
  const user = { id: null, username: 'operator1' };

  const created = createAttachment(db, {
    docType: 'purchase', docId: purchase.id, filename: '供應商發票.pdf',
    contentType: 'application/pdf', data: PDF, user, attachmentsDir: attDir,
  });
  assert.equal(created.original_name, '供應商發票.pdf');
  assert.equal(created.size_bytes, PDF.length);
  assert.equal(created.sha256, sha256Hex(PDF));
  assert.equal(created.uploaded_by_name, 'operator1');
  assert.ok(created.created_at);
  // 實體檔在附件目錄內、檔名為系統產生
  const files = readdirSync(attDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^purchase-\d+-[0-9a-f-]{36}\.pdf$/);
  assert.deepEqual(readFileSync(join(attDir, files[0])), PDF);

  const list = listAttachments(db, 'purchase', purchase.id);
  assert.equal(list.length, 1);
  assert.equal(list[0].stored_name, undefined, '列表不外露實體檔名');

  const downloaded = downloadAttachment(db, created.id, { attachmentsDir: attDir });
  assert.deepEqual(downloaded.data, PDF);

  // 不存在單據不可掛附件
  assert.throws(
    () => createAttachment(db, {
      docType: 'sale', docId: 99999, filename: 'a.pdf', data: PDF, user, attachmentsDir: attDir,
    }),
    (err) => err.code === 'NOT_FOUND',
  );

  // 刪除留稽核、實體檔移除
  deleteAttachment(db, created.id, { attachmentsDir: attDir });
  assert.equal(listAttachments(db, 'purchase', purchase.id).length, 0);
  assert.equal(readdirSync(attDir).length, 0);
  const audits = db.prepare(
    "select action from audit_log where table_name = 'attachments' order by id",
  ).all().map((r) => r.action);
  assert.deepEqual(audits, ['create', 'delete']);

  void sale;
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('F5-T2b: deleting a purchase removes its attachment rows', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商乙' });
  const part = createProduct(db, { name: 'B油封' });
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0,
    items: [{ product_id: part, qty: 5, unit_price_twd: 1000 }],
  });
  const sale = { id: purchase.id };
  // deletePurchase 以預設附件目錄清實體檔（測試隔離目錄）；此處驗證紀錄連帶刪除與稽核，
  // 實體檔連帶清除另以暫存副本 HTTP smoke（INVENTORY_ATTACHMENTS_DIR）驗證。
  createAttachment(db, {
    docType: 'purchase', docId: purchase.id, filename: 'a.pdf',
    data: PDF, user: { username: 'op' }, attachmentsDir: attDir,
  });
  void sale;
  // 進貨單有連結退貨？退貨連結的是銷貨單；進貨可刪（無發票/付款）
  deletePurchase(db, purchase.id);
  assert.equal(db.prepare('select count(*) c from attachments where doc_type = ?').get('purchase').c, 0);
  const audit = db.prepare(
    "select note from audit_log where table_name = 'attachments' and action = 'delete' order by id desc",
  ).get();
  assert.match(audit.note, /連同進貨單/);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('F5-T3: backup zip contains attachments; restore drill SHA256 identical', () => {
  const dir = tmp();
  const attDirA = join(dir, 'att-a');
  const attDirB = join(dir, 'att-b');
  const backupDir = join(dir, 'backups');
  const db = openDb();
  const { purchase, sale, ret } = setupDocs(db);
  createAttachment(db, {
    docType: 'purchase', docId: purchase.id, filename: '發票.pdf', data: PDF,
    user: { username: 'op' }, attachmentsDir: attDirA,
  });
  createAttachment(db, {
    docType: 'sale', docId: sale.id, filename: '簽收.jpg', data: JPG,
    user: { username: 'op' }, attachmentsDir: attDirA,
  });
  createAttachment(db, {
    docType: 'return', docId: ret.id, filename: '折讓.png', data: PNG,
    user: { username: 'op' }, attachmentsDir: attDirA,
  });

  const file = backupDb(db, backupDir, { attachmentsDir: attDirA });
  assert.match(file, /\.zip$/);
  assert.equal(verifyBackupFile(file), true);
  const bundle = readBackupBundle(readFileSync(file));
  assert.equal(bundle.manifest.attachments.length, 3);
  assert.equal(bundle.manifest.schema_version, 16);
  for (const item of bundle.manifest.attachments) {
    assert.equal(sha256Hex(bundle.attachments.get(item.stored_name)), item.sha256);
  }

  // 還原到另一台（新 DB＋空附件目錄）：資料與附件 SHA 一致
  const target = openDb();
  const result = restoreDb(target, file, join(dir, 'backups-b'), { attachmentsDir: attDirB });
  assert.equal(result.format, 'zip');
  assert.equal(result.attachments_restored, 3);
  assert.ok(existsSync(result.backupPath));
  const rows = target.prepare('select * from attachments order by id').all();
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const data = readFileSync(join(attDirB, row.stored_name));
    assert.equal(sha256Hex(data), row.sha256, `${row.original_name} SHA 一致`);
    assert.equal(data.length, row.size_bytes);
  }
  assert.equal(target.prepare('select count(*) c from sales').get().c, 1);
  const audit = target.prepare(
    "select note from audit_log where action = 'restore' order by id desc",
  ).get();
  assert.match(audit.note, /3 份附件（SHA256 一致）/);
  target.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('F5-T4: legacy .db restore clears attachments; pure-db with attachment rows rejected', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  // 舊版備份：v13 程式產生的 DB 快照但無附件紀錄（模擬 v12 備份內容）
  const legacy = openDb();
  legacy.prepare("insert into products (name) values ('舊商品')").run();
  const legacyFile = join(dir, 'legacy.db');
  legacy.prepare('VACUUM INTO ?').run(legacyFile);
  legacy.close();

  const db = openDb();
  const { sale } = setupDocs(db);
  createAttachment(db, {
    docType: 'sale', docId: sale.id, filename: '簽收.png', data: PNG,
    user: { username: 'op' }, attachmentsDir: attDir,
  });
  assert.equal(readdirSync(attDir).length, 1);
  const result = restoreDb(db, legacyFile, join(dir, 'backups'), { attachmentsDir: attDir });
  assert.equal(result.legacy, true);
  assert.equal(result.attachments_cleared, 1);
  assert.deepEqual(
    db.prepare('select name from products').all().map((r) => r.name), ['舊商品'],
  );
  assert.equal(db.prepare('select count(*) c from attachments').get().c, 0);
  assert.equal(readdirSync(attDir).length, 0, '舊備份還原後附件實體檔清空');
  // 還原前備份是 zip 包且含被清除的附件（可回復）
  const pre = readBackupBundle(readFileSync(result.backupPath));
  assert.equal(pre.manifest.attachments.length, 1);
  db.close();

  // 純 .db 含附件紀錄 → 拒絕（缺實體檔）
  const withRows = openDb();
  const docs = setupDocs(withRows);
  createAttachment(withRows, {
    docType: 'sale', docId: docs.sale.id, filename: 'a.pdf', data: PDF,
    user: { username: 'op' }, attachmentsDir: join(dir, 'att-c'),
  });
  const pureDb = join(dir, 'pure.db');
  withRows.prepare('VACUUM INTO ?').run(pureDb);
  withRows.close();
  const target = openDb();
  target.prepare("insert into products (name) values ('目前商品')").run();
  assert.throws(
    () => restoreDb(target, pureDb, join(dir, 'backups2'), { attachmentsDir: join(dir, 'att-d') }),
    /純資料庫檔，但含 1 份附件紀錄/,
  );
  assert.deepEqual(
    target.prepare('select name from products').all().map((r) => r.name), ['目前商品'],
  );
  target.close();
  rmSync(dir, { recursive: true, force: true });
});

test('F5-T5: tampered bundle / traversal entries rejected, current data untouched', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const { sale } = setupDocs(db);
  createAttachment(db, {
    docType: 'sale', docId: sale.id, filename: 'a.pdf', data: PDF,
    user: { username: 'op' }, attachmentsDir: attDir,
  });
  const good = backupDb(db, join(dir, 'backups'), { attachmentsDir: attDir });
  const bundle = readBackupBundle(readFileSync(good));
  const [storedName] = [...bundle.attachments.keys()];

  // 竄改附件內容（manifest 不變）→ SHA 不符拒絕
  const tampered = createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(bundle.manifest)) },
    { name: 'inventory.db', data: bundle.dbData },
    { name: `attachments/${storedName}`, data: Buffer.from('%PDF-tampered') },
  ]);
  const tamperedFile = join(dir, 'tampered.zip');
  writeFileSync(tamperedFile, tampered);
  assert.equal(verifyBackupFile(tamperedFile), false);
  const target = openDb();
  target.prepare("insert into products (name) values ('目前商品')").run();
  assert.throws(
    () => restoreDb(target, tamperedFile, join(dir, 'b2'), { attachmentsDir: join(dir, 'att2') }),
    /SHA256 不一致/,
  );
  assert.deepEqual(
    target.prepare('select name from products').all().map((r) => r.name), ['目前商品'],
  );

  // zip 條目路徑穿越 → 拒絕
  assert.throws(
    () => readZip(createZip([{ name: 'ok.txt', data: Buffer.from('x') }]).subarray(0, 10)),
    /備份包/,
  );
  const evil = (() => {
    // 手工組一個含 ../ 條目的 zip（createZip 本身會拒絕，故直接改名長度相同條目）
    const zip = createZip([{ name: 'aa/bb.txt', data: Buffer.from('x') }]);
    const idx = zip.indexOf('aa/bb.txt');
    zip.write('../bb.txt', idx, 'utf8');
    const idx2 = zip.indexOf('aa/bb.txt', idx + 1);
    if (idx2 >= 0) zip.write('../bb.txt', idx2, 'utf8');
    return zip;
  })();
  assert.throws(() => readZip(evil), /不安全的檔案路徑/);

  // 附件實體檔遺失時改降級備份（Batch1 C組 M3）：不擋備份，manifest 明示缺檔，
  // 且降級包通過驗證、可還原（詳見 backup-batch1.test.mjs）。
  rmSync(join(attDir, readdirSync(attDir)[0]));
  const degradedFile = backupDb(db, join(dir, 'backups'), { attachmentsDir: attDir });
  const degraded = readBackupBundle(readFileSync(degradedFile));
  assert.equal(degraded.manifest.degraded, true);
  assert.equal(degraded.manifest.missing_attachments.length, 1);
  assert.equal(degraded.manifest.missing_attachments[0].original_name, 'a.pdf');
  assert.equal(verifyBackupFile(degradedFile), true);
  target.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('F5-T5b: restore proceeds when current attachment files are missing', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const { sale } = setupDocs(db);
  createAttachment(db, {
    docType: 'sale', docId: sale.id, filename: 'a.pdf', data: PDF,
    user: { username: 'op' }, attachmentsDir: attDir,
  });
  const good = backupDb(db, join(dir, 'backups'), { attachmentsDir: attDir });
  // 模擬附件實體檔遺失：還原不可被還原前備份擋住，回復點為降級 zip 並警示缺檔。
  rmSync(join(attDir, readdirSync(attDir)[0]));
  const result = restoreDb(db, good, join(dir, 'backups'), { attachmentsDir: attDir });
  assert.equal(result.attachments_restored, 1);
  assert.match(result.pre_restore_backup_warning, /降級備份/);
  assert.match(result.pre_restore_backup_warning, /a\.pdf/);
  assert.match(result.backupPath, /\.zip$/);
  assert.equal(verifyBackupFile(result.backupPath), true);
  const rows = db.prepare('select * from attachments').all();
  assert.equal(sha256Hex(readFileSync(join(attDir, rows[0].stored_name))), rows[0].sha256);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('F5-T6: auto backup + reset include/clear attachments', () => {
  const dir = tmp();
  const attDir = join(dir, 'attachments');
  const db = openDb();
  const { sale } = setupDocs(db);
  createAttachment(db, {
    docType: 'sale', docId: sale.id, filename: 'a.pdf', data: PDF,
    user: { username: 'op' }, attachmentsDir: attDir,
  });
  db.prepare("insert into settings (key, value) values ('backup_dir', ?) on conflict(key) do update set value = excluded.value").run(join(dir, 'auto'));
  const result = runAutoBackup(db, { attachmentsDir: attDir });
  assert.equal(result.error, null);
  assert.match(result.path, /進銷存-auto-.*\.zip$/);
  assert.equal(readBackupBundle(readFileSync(result.path)).manifest.attachments.length, 1);

  const reset = resetDb(db, join(dir, 'backups'), { attachmentsDir: attDir });
  assert.equal(readBackupBundle(readFileSync(reset.backupPath)).manifest.attachments.length, 1);
  assert.equal(db.prepare('select count(*) c from attachments').get().c, 0);
  assert.equal(readdirSync(attDir).length, 0);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('F5-T7: print documents are whitelist-built (sale without cost, purchase with L-3 totals)', () => {
  const db = openDb();
  db.prepare("insert into settings (key, value) values ('company_name', 'MILO 油封') on conflict(key) do update set value = excluded.value").run();
  const { purchase, sale } = setupDocs(db);

  const saleDoc = salePrintDocument(db, sale.id, { expandComponents: true });
  assert.equal(saleDoc.title, '出貨單');
  assert.equal(saleDoc.company.name, 'MILO 油封');
  assert.equal(saleDoc.party.name, '客戶甲');
  assert.equal(saleDoc.subtotal_twd, 150000);
  assert.equal(saleDoc.tax_twd, 7500);
  assert.equal(saleDoc.total_twd, 157500);
  assert.equal(saleDoc.note, '出貨備註');
  assert.equal(saleDoc.items[0].unit, 'set');
  assert.equal(saleDoc.items[0].components[0].name, 'A油封');
  assert.equal(saleDoc.items[0].components[0].qty_per_set, 2);
  assert.equal(saleDoc.items[0].components[0].total_qty, 6);
  const saleJson = JSON.stringify(saleDoc);
  for (const forbidden of ['cost', 'landed', 'avg_cost', 'customs', 'freight']) {
    assert.ok(!saleJson.includes(forbidden), `出貨單列印不得含 ${forbidden}`);
  }
  // 未展開時不含組成
  assert.equal(salePrintDocument(db, sale.id).items[0].components, undefined);

  const purchaseDoc = purchasePrintDocument(db, purchase.id);
  assert.equal(purchaseDoc.title, '進貨單');
  assert.equal(purchaseDoc.party.name, '供應商甲');
  assert.equal(purchaseDoc.subtotal_twd, 200000);
  assert.equal(purchaseDoc.total_twd, 210000);
  assert.equal(purchaseDoc.customs_duty_twd, 77700);
  assert.equal(purchaseDoc.freight_twd, 88800);
  assert.equal(typeof purchaseDoc.total_cost_twd, 'number');
  assert.equal(purchaseDoc.balance_twd, purchaseDoc.total_twd - purchaseDoc.paid_amount_twd);
  const purchaseJson = JSON.stringify(purchaseDoc);
  for (const forbidden of ['landed', 'avg_cost', 'source_']) {
    assert.ok(!purchaseJson.includes(forbidden), `進貨單列印不得含 ${forbidden}`);
  }
  db.close();
});

test('F5-T8: schema v12 -> v13 migration adds attachments, pre-migration zip backup', () => {
  const dir = tmp();
  const file = join(dir, 'v12.db');
  const seed = openDb(file);
  seed.prepare("insert into products (name) values ('既有商品')").run();
  seed.exec('drop table attachments');
  downgradeUnitCostColumns(seed); // v14 前單位成本為分（*_twd）
  seed.exec('PRAGMA user_version = 12');
  seed.close();

  const db = openDb(file);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 16);
  assert.ok(db.prepare("select name from sqlite_master where name = 'attachments'").get());
  assert.deepEqual(db.prepare('select name from products').all().map((r) => r.name), ['既有商品']);
  const audit = db.prepare(
    "select note from audit_log where action = 'migrate' and note like '%v12→v13%' order by id desc",
  ).get();
  assert.match(audit.note, /v12→v13/);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('F5-T9: HTTP permissions — reader invisible, operator upload/download, admin delete', async () => {
  const dir = tmp();
  const { port, close } = await startServer({
    dbFile: join(dir, 'app.db'), port: 0, openBrowser: false, autoBackup: false,
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    const { cookie: adminCookie } = await setupAdmin(base);
    const post = (path, body, cookie) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });
    await post('/api/users', { username: 'operator1', password: 'Operator1234', role: 'operator' }, adminCookie);
    await post('/api/users', { username: 'reader1', password: 'Reader1234', role: 'reader' }, adminCookie);
    const { cookie: operatorCookie } = await login(base, 'operator1', 'Operator1234');
    const { cookie: readerCookie } = await login(base, 'reader1', 'Reader1234');

    const supplier = await (await post('/api/suppliers', { name: '供應商甲' }, adminCookie)).json();
    const customer = await (await post('/api/customers', { name: '客戶甲' }, adminCookie)).json();
    const product = await (await post('/api/products', { name: 'A油封' }, adminCookie)).json();
    const supplierId = supplier.data.id ?? supplier.data;
    const customerId = customer.data.id ?? customer.data;
    const productId = product.data.id ?? product.data;
    const purchase = await (await post('/api/purchases', {
      supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0,
      items: [{ product_id: productId, qty: 10, unit_price_twd: 10000 }],
    }, adminCookie)).json();
    const sale = await (await post('/api/sales', {
      customer_id: customerId, date: '2026-12-02', tax_rate: 0.05,
      items: [{ product_id: productId, qty: 2, price_unit: 'pcs', unit_price_twd: 12000 }],
    }, adminCookie)).json();
    const purchaseId = purchase.data.id;
    const saleId = sale.data.id;

    const upload = (path, cookie, { filename = '發票.pdf', type = 'application/pdf', body = PDF } = {}) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': type, 'X-Filename': encodeURIComponent(filename), Cookie: cookie },
      body,
    });

    // reader：列表/上傳/下載/刪除全 403，單據詳情不含附件資訊
    assert.equal((await fetch(`${base}/api/purchases/${purchaseId}/attachments`, { headers: { Cookie: readerCookie } })).status, 403);
    assert.equal((await upload(`/api/purchases/${purchaseId}/attachments`, readerCookie)).status, 403);
    const readerSale = await (await fetch(`${base}/api/sales/${saleId}`, { headers: { Cookie: readerCookie } })).json();
    assert.ok(!JSON.stringify(readerSale).includes('attachment'), 'reader 單據詳情不得含附件資訊');

    // operator 上傳成功（含穿越檔名消毒）
    const up = await upload(`/api/purchases/${purchaseId}/attachments`, operatorCookie, { filename: '../../發票.pdf' });
    assert.equal(up.status, 201);
    const created = (await up.json()).data;
    assert.equal(created.original_name, '發票.pdf');
    assert.equal(created.uploaded_by_name, 'operator1');
    assert.equal(created.sha256, sha256Hex(PDF));

    // operator 列表/下載；reader 下載 403
    const list = await (await fetch(`${base}/api/purchases/${purchaseId}/attachments`, { headers: { Cookie: operatorCookie } })).json();
    assert.equal(list.data.length, 1);
    const dl = await fetch(`${base}/api/attachments/${created.id}/download`, { headers: { Cookie: operatorCookie } });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-type'), 'application/pdf');
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), PDF);
    assert.equal((await fetch(`${base}/api/attachments/${created.id}/download`, { headers: { Cookie: readerCookie } })).status, 403);

    // 類型/大小限制
    assert.equal((await upload(`/api/sales/${saleId}/attachments`, operatorCookie, { filename: 'a.exe', type: 'application/octet-stream' })).status, 400);
    assert.equal((await upload(`/api/sales/${saleId}/attachments`, operatorCookie, { filename: 'a.pdf', body: Buffer.from('fake') })).status, 400);
    const big = Buffer.concat([PDF, Buffer.alloc(MAX_ATTACHMENT_BYTES)]);
    assert.equal((await upload(`/api/sales/${saleId}/attachments`, operatorCookie, { body: big })).status, 413);

    // 刪除：operator 403、reader 403、admin 成功且留稽核
    const del = (cookie) => fetch(`${base}/api/attachments/${created.id}`, { method: 'DELETE', headers: { Cookie: cookie } });
    assert.equal((await del(operatorCookie)).status, 403);
    assert.equal((await del(readerCookie)).status, 403);
    assert.equal((await del(adminCookie)).status, 200);
    const audit = await (await fetch(`${base}/api/settings/audit?action=delete&q=attachments`, { headers: { Cookie: adminCookie } })).json();
    assert.ok(audit.data.some((row) => row.table_name === 'attachments'));

    // 列印：reader 出貨單可、進貨單 403；內容不含成本
    const salePrint = await fetch(`${base}/api/sales/${saleId}/print`, { headers: { Cookie: readerCookie } });
    assert.equal(salePrint.status, 200);
    const salePrintBody = await salePrint.text();
    assert.ok(!salePrintBody.includes('cost'), '出貨單列印不得含成本欄位');
    assert.equal((await fetch(`${base}/api/purchases/${purchaseId}/print`, { headers: { Cookie: readerCookie } })).status, 403);
    const purchasePrint = await fetch(`${base}/api/purchases/${purchaseId}/print`, { headers: { Cookie: operatorCookie } });
    assert.equal(purchasePrint.status, 200);
    assert.ok(!(await purchasePrint.text()).includes('landed'));

    // 備份下載為 zip 包；還原上傳 zip 後附件仍在
    const up2 = await upload(`/api/sales/${saleId}/attachments`, operatorCookie, { filename: '簽收.png', type: 'image/png', body: PNG });
    assert.equal(up2.status, 201);
    const backupRes = await fetch(`${base}/api/settings/backup/download`, { headers: { Cookie: adminCookie } });
    assert.equal(backupRes.status, 200);
    assert.match(backupRes.headers.get('content-disposition'), /\.zip/);
    const backupBytes = Buffer.from(await backupRes.arrayBuffer());
    assert.equal(readBackupBundle(backupBytes).manifest.attachments.length, 1);
    const restoreRes = await fetch(`${base}/api/settings/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Cookie: adminCookie },
      body: backupBytes,
    });
    assert.equal(restoreRes.status, 200);
    const restoreBody = await restoreRes.json();
    assert.equal(restoreBody.data.format, 'zip');
    assert.equal(restoreBody.data.attachments_restored, 1);
    // 還原後重新登入（sessions 已還原為備份時點），附件可下載且 SHA 一致
    const { cookie: adminCookie2 } = await login(base, 'admin', 'Admin1234');
    const listAfter = await (await fetch(`${base}/api/sales/${saleId}/attachments`, { headers: { Cookie: adminCookie2 } })).json();
    assert.equal(listAfter.data.length, 1);
    assert.equal(listAfter.data[0].sha256, sha256Hex(PNG));
    const dlAfter = await fetch(`${base}/api/attachments/${listAfter.data[0].id}/download`, { headers: { Cookie: adminCookie2 } });
    assert.deepEqual(Buffer.from(await dlAfter.arrayBuffer()), PNG);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

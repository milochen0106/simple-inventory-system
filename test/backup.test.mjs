import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, rmSync, writeFileSync, utimesSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { backupDb, pruneBackups, resetDb, restoreDb } from '../src/backup.mjs';
import { readBackupBundle } from '../src/backup-bundle.mjs';
import { downgradeUnitCostColumns } from './auth-helper.mjs';

const TMPDIR = join(import.meta.dirname, '..', 'tmp-backup-test');

test('backupDb writes a zip bundle with a usable sqlite snapshot', () => {
  const tmpdir = TMPDIR;
  mkdirSync(tmpdir, { recursive: true });

  const db = openDb(':memory:');
  db.prepare('create table test_table (id integer primary key, name text)').run();
  db.prepare('insert into test_table (name) values (?)').run('hello');

  const file = backupDb(db, tmpdir);
  assert.ok(existsSync(file), `備份檔應存在：${file}`);
  assert.match(file, /進銷存-\d{8}-\d{6}-\d{3}\.zip$/, '備份檔名應含精確時間戳（Sprint 11 zip 包）');

  const bundle = readBackupBundle(readFileSync(file));
  assert.equal(bundle.manifest.format, 'milo-erp-backup');
  assert.deepEqual(bundle.manifest.attachments, []);
  const extracted = join(tmpdir, 'extracted.db');
  writeFileSync(extracted, bundle.dbData);
  const copy = openDb(extracted);
  const count = copy.prepare('select count(*) c from test_table').get().c;
  assert.equal(count, 1);
  copy.close();
  db.close();

  unlinkSync(file);
  rmSync(tmpdir, { recursive: true, force: true });
});

test('backup filename uses a sortable timestamp', () => {
  const tmpdir = TMPDIR;
  mkdirSync(tmpdir, { recursive: true });

  const db = openDb(':memory:');
  const file = backupDb(db, tmpdir);
  assert.match(file, /進銷存-\d{8}-\d{6}-\d{3}\.zip$/);
  db.close();

  unlinkSync(file);
  rmSync(tmpdir, { recursive: true, force: true });
});

test('reset backs up first and clears all business data', () => {
  const db = openDb();
  const dir = join(TMPDIR, 'reset');
  mkdirSync(dir, { recursive: true });
  db.prepare("insert into products (name) values ('測試商品')").run();
  const result = resetDb(db, dir);
  assert.ok(existsSync(result.backupPath));
  assert.equal(db.prepare('select count(*) c from products').get().c, 0);
  assert.equal(db.prepare("select value from settings where key='demo_seeded'").get().value, '1');
  assert.equal(db.prepare("select count(*) c from audit_log where action='reset'").get().c, 1);
  db.close();
  rmSync(join(TMPDIR, 'reset'), { recursive: true, force: true });
});

test('restore validates, backs up current data, then restores database content', () => {
  const source = openDb();
  source.prepare("insert into products (name) values ('備份商品')").run();
  const sourceDir = join(TMPDIR, 'restore-source');
  const targetDir = join(TMPDIR, 'restore-target');
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(targetDir, { recursive: true });
  const file = backupDb(source, sourceDir);
  const target = openDb();
  target.prepare("insert into products (name) values ('目前商品')").run();
  const result = restoreDb(target, file, targetDir);
  assert.ok(existsSync(result.backupPath));
  assert.deepEqual(target.prepare('select name from products').all().map((r) => r.name), ['備份商品']);
  assert.equal(target.prepare('pragma foreign_key_check').all().length, 0);
  target.close();
  source.close();
  rmSync(sourceDir, { recursive: true, force: true });
  rmSync(targetDir, { recursive: true, force: true });
});

test('restore migrates a legacy backup copy without modifying the uploaded source', () => {
  const source = openDb();
  source.prepare("insert into products (name) values ('舊版備份商品')").run();
  downgradeUnitCostColumns(source); // v14 前單位成本為分（*_twd）
  source.exec('PRAGMA user_version = 3');
  const sourceDir = join(TMPDIR, 'legacy-source');
  const targetDir = join(TMPDIR, 'legacy-target');
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(targetDir, { recursive: true });
  const file = backupDb(source, sourceDir);
  const target = openDb();
  const result = restoreDb(target, file, targetDir);
  assert.equal(Number(target.prepare('PRAGMA user_version').get().user_version), 16);
  assert.equal(Number(source.prepare('PRAGMA user_version').get().user_version), 3);
  assert.deepEqual(target.prepare('select name from products').all().map((r) => r.name), ['舊版備份商品']);
  // 還原時在副本上跑遷移：舊商品回填 SKU，來源檔不受影響
  assert.equal(target.prepare("select sku from products where name = '舊版備份商品'").get().sku, 'SKU-000001');
  assert.ok(existsSync(result.backupPath));
  target.close();
  source.close();
  rmSync(sourceDir, { recursive: true, force: true });
  rmSync(targetDir, { recursive: true, force: true });
});

test('invalid restore leaves current data unchanged and does not overwrite it', () => {
  const dir = join(TMPDIR, 'invalid-restore');
  mkdirSync(dir, { recursive: true });
  const invalid = join(dir, 'invalid.db');
  writeFileSync(invalid, 'not a sqlite database');
  const db = openDb();
  db.prepare("insert into products (name) values ('目前商品')").run();
  assert.throws(() => restoreDb(db, invalid, dir), /無法讀取備份檔/);
  assert.deepEqual(db.prepare('select name from products').all().map((r) => r.name), ['目前商品']);
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('進銷存-')).length, 0);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('pruneBackups keeps only the newest N files', () => {
  const tmpdir = TMPDIR;
  mkdirSync(tmpdir, { recursive: true });

  for (let i = 0; i < 10; i++) {
    // Sprint 11：新 zip 與舊 .db 一併計入保留份數。
    const name = `進銷存-2026120${i}-1200.${i % 2 ? 'zip' : 'db'}`;
    const path = join(tmpdir, name);
    writeFileSync(path, '');
    const time = (Date.now() / 1000) + i;
    utimesSync(path, time, time);
  }

  pruneBackups(tmpdir, 3);

  const remaining = readdirSync(tmpdir).filter((f) => f.endsWith('.db') || f.endsWith('.zip'));
  assert.equal(remaining.length, 3, `應保留 3 個備份，實際：${remaining.length}`);

  const remainingWithTime = remaining.map((f) => ({
    name: f,
    mtime: statSync(join(tmpdir, f)).mtimeMs,
  })).sort((a, b) => b.mtime - a.mtime);
  assert.equal(remainingWithTime[0].name, '進銷存-20261209-1200.zip');
  assert.equal(remainingWithTime[1].name, '進銷存-20261208-1200.db');
  assert.equal(remainingWithTime[2].name, '進銷存-20261207-1200.zip');

  for (const f of remaining) unlinkSync(join(tmpdir, f));
  rmSync(tmpdir, { recursive: true, force: true });
});

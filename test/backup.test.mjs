import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, unlinkSync, rmSync, writeFileSync, utimesSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { backupDb, pruneBackups } from '../src/backup.mjs';

const TMPDIR = join(import.meta.dirname, '..', 'tmp-backup-test');

test('backupDb writes a usable sqlite file', () => {
  const tmpdir = TMPDIR;
  mkdirSync(tmpdir, { recursive: true });

  const db = openDb(':memory:');
  db.prepare('create table test_table (id integer primary key, name text)').run();
  db.prepare('insert into test_table (name) values (?)').run('hello');

  const file = backupDb(db, tmpdir);
  assert.ok(existsSync(file), `備份檔應存在：${file}`);
  assert.match(file, /進銷存-\d{8}-\d{4}\.db$/, '備份檔名應含日期時間戳');

  const copy = openDb(file);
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
  assert.match(file, /進銷存-\d{8}-\d{4}\.db$/);
  db.close();

  unlinkSync(file);
  rmSync(tmpdir, { recursive: true, force: true });
});

test('pruneBackups keeps only the newest N files', () => {
  const tmpdir = TMPDIR;
  mkdirSync(tmpdir, { recursive: true });

  for (let i = 0; i < 10; i++) {
    const name = `進銷存-2026120${i}-1200.db`;
    const path = join(tmpdir, name);
    writeFileSync(path, '');
    const time = (Date.now() / 1000) + i;
    utimesSync(path, time, time);
  }

  pruneBackups(tmpdir, 3);

  const remaining = readdirSync(tmpdir).filter((f) => f.endsWith('.db'));
  assert.equal(remaining.length, 3, `應保留 3 個備份，實際：${remaining.length}`);

  const remainingWithTime = remaining.map((f) => ({
    name: f,
    mtime: statSync(join(tmpdir, f)).mtimeMs,
  })).sort((a, b) => b.mtime - a.mtime);
  assert.equal(remainingWithTime[0].name, '進銷存-20261209-1200.db');
  assert.equal(remainingWithTime[1].name, '進銷存-20261208-1200.db');
  assert.equal(remainingWithTime[2].name, '進銷存-20261207-1200.db');

  for (const f of remaining) unlinkSync(join(tmpdir, f));
  rmSync(tmpdir, { recursive: true, force: true });
});

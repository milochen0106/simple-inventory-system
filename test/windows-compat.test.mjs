// Windows 相容與測試隔離回歸測試（v1.12.3）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { resolveBackupDir } from '../src/backup.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('openDb migration failure closes handle so file can be removed (Windows EPERM guard)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inventory-open-fail-'));
  const file = join(dir, 'future.db');
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 99');
  raw.close();
  assert.throws(() => openDb(file));
  // 控制代碼未釋放時 Windows rmSync 會 EPERM；修復後應可直接刪除。
  rmSync(dir, { recursive: true, force: true });
});

test('backup base: env override wins; tests isolated from repo backups/', () => {
  const prev = process.env.INVENTORY_BACKUP_BASE_DIR;
  try {
    delete process.env.INVENTORY_BACKUP_BASE_DIR;
    const isolated = resolveBackupDir('backups');
    assert.notEqual(isolated, join(REPO_ROOT, 'backups'), '測試備份不得寫入正式 backups/');
    assert.ok(isolated.startsWith(tmpdir()), `測試備份應隔離到暫存目錄：${isolated}`);

    const override = mkdtempSync(join(tmpdir(), 'inventory-backup-override-'));
    process.env.INVENTORY_BACKUP_BASE_DIR = override;
    assert.equal(resolveBackupDir('backups'), join(override, 'backups'));
    rmSync(override, { recursive: true, force: true });
  } finally {
    if (prev === undefined) delete process.env.INVENTORY_BACKUP_BASE_DIR;
    else process.env.INVENTORY_BACKUP_BASE_DIR = prev;
  }
});

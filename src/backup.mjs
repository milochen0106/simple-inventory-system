// 資料庫備份與清理（spec §9：重建空白資料庫前先備份）。
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/** 備份資料庫到目標目錄，回傳備份檔完整路徑。
 * 檔名：進銷存-YYYYMMDD-HHMM.db（可排序）。
 * 使用 VACUUM INTO，確保備份檔是乾淨的、可獨立開啟的 SQLite 檔。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dir 備份目錄
 * @returns {string} 備份檔完整路徑
 */
export function backupDb(db, dir) {
  mkdirSync(dir, { recursive: true });

  const now = new Date();
  const ts = `${now.getFullYear()}${(now.getMonth() + 1).toString().padStart(2, '0')}${now.getDate().toString().padStart(2, '0')}-${now.getHours().toString().padStart(2, '0')}${now.getMinutes().toString().padStart(2, '0')}`;
  const file = join(dir, `進銷存-${ts}.db`);

  // VACUUM INTO 會建立一個新的、不含空間碎片的資料庫副本
  db.prepare(`VACUUM INTO ?`).run(file);

  return file;
}

/** 清理舊備份，只保留最新的 keep 個檔案。
 *
 * @param {string} dir 備份目錄
 * @param {number} [keep=7] 保留數量
 */
export function pruneBackups(dir, keep = 7) {
  if (!existsSync(dir)) return;

  const files = readdirSync(dir)
    .filter((name) => name.startsWith('進銷存-') && name.endsWith('.db'))
    .map((name) => ({ name, path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime); // 新到舊

  for (const f of files.slice(keep)) {
    try { unlinkSync(f.path); } catch { /* 忽略錯誤 */ }
  }
}

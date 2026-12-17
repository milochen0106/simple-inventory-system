// D14：立即執行一次自動備份（供 Windows 工作排程器定時呼叫）。
// 用法：node scripts/backup-now.mjs [資料庫路徑]（預設 data/inventory.db）
// 附件目錄跟隨資料庫檔案位置（同層 attachments/），自訂 DB 路徑亦然（N3）。
import { resolve } from 'node:path';
import { openDb } from '../src/db.mjs';
import { runAutoBackup } from '../src/backup.mjs';

const dbFile = resolve(process.argv[2] || 'data/inventory.db');
const db = openDb(dbFile);
try {
  const result = runAutoBackup(db);
  if (result.path) console.log(`備份完成：${result.path}`);
  if (result.secondaryPath) console.log(`異地備份：${result.secondaryPath}`);
  if (result.error) { console.error(`備份警告：${result.error}`); process.exitCode = result.path ? 0 : 1; }
} finally { db.close(); }

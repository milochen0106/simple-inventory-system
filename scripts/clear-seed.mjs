// 示範資料清除指令（D2-6）：
//   node scripts/clear-seed.mjs [資料庫檔案] [--backup-dir 目錄]
// 流程：先備份（備份失敗即中止）→ 混雜保護檢查 → 僅刪除可識別的示範列。
// 混雜時回 409 SEED_DATA_PRESENT 意義的錯誤並列出阻擋原因，不刪除任何資料。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { clearSeedData } from '../src/seed.mjs';

const __dirname = resolve(fileURLToPath(import.meta.url), '..', '..');

const args = process.argv.slice(2);
const dbFile = args.find((a) => !a.startsWith('--')) ? resolve(args.find((a) => !a.startsWith('--'))) : resolve(__dirname, 'data', 'inventory.db');
const backupDirArg = args.find((a) => a.startsWith('--backup-dir='));
const backupDir = backupDirArg ? backupDirArg.slice('--backup-dir='.length) : 'backups';

const db = openDb(dbFile);
try {
  const report = clearSeedData(db, { backupDir });
  console.log(`示範資料清除完成（備份：${report.backup_path}）`);
  console.log(JSON.stringify(report, null, 2));
} catch (err) {
  console.error(`清除失敗：${err.message}`);
  if (err.details?.blocking) {
    for (const reason of err.details.blocking) console.error(`  - ${reason}`);
  } else if (err.details) {
    console.error(JSON.stringify(err.details));
  }
  process.exit(1);
}

// 示範資料灌入指令（D2-2，唯一 opt-in 形式）：
//   SEED_DEMO=1 node scripts/seed-demo.mjs [資料庫檔案]
// 未帶 SEED_DEMO=1 時拒絕執行，避免誤觸。資料庫預設為 data/inventory.db。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { seedDemo } from '../src/seed.mjs';

const __dirname = resolve(fileURLToPath(import.meta.url), '..', '..');

if (process.env.SEED_DEMO !== '1') {
  console.error('拒絕執行：灌入示範資料必須顯性確認，請執行 SEED_DEMO=1 node scripts/seed-demo.mjs');
  process.exit(2);
}

const dbFile = process.argv[2] ? resolve(process.argv[2]) : resolve(__dirname, 'data', 'inventory.db');
const db = openDb(dbFile);
try {
  const ids = seedDemo(db);
  const counts = Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, v.length]));
  console.log(`示範資料已灌入 ${dbFile}`);
  console.log(JSON.stringify(counts));
} catch (err) {
  console.error(`灌入失敗：${err.message}`);
  if (err.details) console.error(JSON.stringify(err.details));
  process.exit(1);
}

// 唯讀金額稽核（全台幣）：勾稽進貨單頭 subtotal_twd+tax_twd=total_twd、明細加總=subtotal_twd。
//
// 用法：
//   node scripts/audit-money.mjs <SQLite 檔案路徑>
//
// 保證：只用 readOnly 連線與 SELECT，本腳本不會修改主資料庫檔案。
// 注意：資料庫為 WAL 模式時，開啟（即使唯讀）可能產生或更新 <路徑>-shm、
//       <路徑>-wal 副檔；請對備份副本執行，勿對執行中的資料庫執行。
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function usage() {
  console.error('用法：node scripts/audit-money.mjs <SQLite 檔案路徑>');
}

console.error('警告：請對備份副本執行，勿對執行中的資料庫執行。');

const inputPath = process.argv[2];
if (!inputPath) {
  usage();
  process.exit(1);
}

const dbPath = resolve(inputPath);
if (!existsSync(dbPath)) {
  console.error(`找不到資料庫檔案：${dbPath}`);
  process.exit(1);
}

// WAL 尚未 checkpoint 時，最新資料可能還在 -wal 副檔；只複製主檔會漏資料。
const walPath = `${dbPath}-wal`;
if (existsSync(walPath)) {
  const walSize = statSync(walPath).size;
  if (walSize > 0) {
    console.error(
      `警告：偵測到 ${walPath}（${walSize} bytes）。`
      + '資料庫可能正在使用或尚未 checkpoint，只複製主檔會漏掉最新資料；'
      + '請關閉程式後再執行，或改用程式內建備份檔。',
    );
  }
}

let db;
try {
  db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA query_only = ON');

  const rows = db.prepare(`
    select p.id as purchase_id, p.doc_no, p.supplier_id, p.date,
           p.subtotal_twd, p.tax_twd, p.total_twd,
           pi.amount_twd
      from purchases p
      left join purchase_items pi on pi.purchase_id = p.id
     order by p.date, p.id, pi.id
  `).all();

  const docs = new Map();
  for (const row of rows) {
    let doc = docs.get(row.purchase_id);
    if (!doc) {
      doc = { header: row, amounts: [] };
      docs.set(row.purchase_id, doc);
    }
    if (row.amount_twd != null) doc.amounts.push(Number(row.amount_twd));
  }

  // 已開立（issued／paid）的供應商對帳單期間；只用來標示快照保護狀態。
  const issuedStatements = db.prepare(`
    select party_id, period_start, period_end, doc_no, status
      from statements
     where type = 'supplier' and status != 'draft'
     order by period_start, id
  `).all();

  const differences = [];
  for (const { header, amounts } of docs.values()) {
    const subtotal = Number(header.subtotal_twd);
    const tax = Number(header.tax_twd);
    const total = Number(header.total_twd);
    const itemsSum = amounts.reduce((sum, v) => sum + v, 0);
    const expected = subtotal + tax;
    const problems = [];
    if (expected !== total) problems.push(`單頭勾稽差 ${total - expected} 分`);
    if (amounts.length && itemsSum !== subtotal) problems.push(`明細加總差 ${itemsSum - subtotal} 分`);
    if (problems.length === 0) continue;

    const covering = issuedStatements.find((stmt) => (
      Number(stmt.party_id) === Number(header.supplier_id)
      && stmt.period_start <= header.date
      && stmt.period_end >= header.date
    ));

    differences.push({
      docNo: header.doc_no,
      date: header.date,
      oldValue: expected,
      newValue: total,
      difference: total - expected,
      note: problems.join('；'),
      snapshotProtected: Boolean(covering),
      statementDocNo: covering?.doc_no ?? null,
    });
  }

  const totalDifference = differences.reduce((sum, item) => sum + item.difference, 0);

  console.log(`資料庫：${dbPath}（唯讀開啟）`);
  console.log('');
  if (differences.length === 0) {
    console.log('沒有差異：所有進貨單金額勾稽一致。');
  } else {
    console.log('單號\t日期\t應為\t實際\t差額\t問題\t快照狀態');
    for (const item of differences) {
      const snapshotNote = item.snapshotProtected
        ? `已開立 ${item.statementDocNo}，快照不會被改寫`
        : '未開立對帳單（草稿／即時查詢會用新值）';
      console.log([
        item.docNo,
        item.date,
        item.oldValue,
        item.newValue,
        item.difference,
        item.note,
        snapshotNote,
      ].join('\t'));
    }
    console.log('');
  }
  console.log(`差異筆數：${differences.length}`);
  console.log(`總差額（實際 - 應為）：${totalDifference} 分`);
} catch (err) {
  console.error(`稽核失敗：${err.message}`);
  process.exitCode = 1;
} finally {
  if (db) db.close();
}

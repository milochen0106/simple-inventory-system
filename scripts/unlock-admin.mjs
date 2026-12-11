// 本機解鎖／重設帳號指令碼（D1，Sprint 2）。
//
// 用途：唯一管理者被鎖定（連續登入失敗 5 次）或忘記密碼時，以本機指令解鎖或重設。
// 因為系統只綁定 127.0.0.1，能在本機執行此指令等同實體存取，不因此降低安全性。
// 臨時密碼只會在終端機顯示一次，請立即轉告當事人並請其登入後變更密碼。
//
// 用法（於專案根目錄執行）：
//   node scripts/unlock-admin.mjs --list
//       列出全部使用者、角色、啟用狀態、失敗次數與鎖定狀態。
//   node scripts/unlock-admin.mjs <使用者名稱>
//       解鎖該帳號（清除失敗次數與鎖定時間）。
//   node scripts/unlock-admin.mjs <使用者名稱> --reset-password
//       解鎖並重設密碼為一次性臨時密碼（下次登入須變更），同時撤銷該帳號全部工作階段。
//   node scripts/unlock-admin.mjs <使用者名稱> --db <資料庫路徑>
//       指定資料庫檔案（預設 data/inventory.db）。
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { getUserByUsername, listUsers, resetPasswordByAdmin, unlockUser } from '../src/auth.mjs';

const __dirname = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function usage() {
  console.log('用法：');
  console.log('  node scripts/unlock-admin.mjs --list');
  console.log('  node scripts/unlock-admin.mjs <使用者名稱> [--reset-password] [--db <資料庫路徑>]');
}

function main() {
  const args = process.argv.slice(2);
  let dbFile = resolve(__dirname, 'data', 'inventory.db');
  const dbIndex = args.indexOf('--db');
  if (dbIndex !== -1) {
    dbFile = resolve(args[dbIndex + 1] ?? '');
    args.splice(dbIndex, 2);
  }
  const resetPassword = args.includes('--reset-password');
  const rest = args.filter((a) => a !== '--reset-password');

  const db = openDb(dbFile);
  try {
    if (rest.includes('--list') || rest.length === 0) {
      if (rest.length === 0) usage();
      const users = listUsers(db);
      if (users.length === 0) {
        console.log('尚未建立任何使用者，請先以首次設定建立管理者帳號。');
        return;
      }
      console.log('使用者一覽：');
      for (const u of users) {
        const locked = u.locked_until && Date.parse(u.locked_until) > Date.now()
          ? `鎖定中至 ${u.locked_until}`
          : '未鎖定';
        console.log(`  ${u.username}（${u.role}，${u.is_active ? '啟用' : '停用'}，失敗 ${u.failed_attempts} 次，${locked}）`);
      }
      return;
    }

    const username = rest[0];
    const user = getUserByUsername(db, username);
    if (!user) {
      console.error(`找不到使用者「${username}」。`);
      process.exitCode = 1;
      return;
    }

    // 本機指令碼無登入者，稽核 user_id 為 NULL（可據此分辨非登入管理者操作）。
    // unlockUser / resetPasswordByAdmin 已各自寫入稽核紀錄。
    unlockUser(db, null, user.id);
    console.log(`已解鎖使用者「${user.username}」。`);

    if (resetPassword) {
      const { tempPassword } = resetPasswordByAdmin(db, null, user.id);
      console.log(`臨時密碼（只顯示一次）：${tempPassword}`);
      console.log('請轉告當事人以此臨時密碼登入，登入後須立即變更密碼。');
    }
  } finally {
    db.close();
  }
}

main();

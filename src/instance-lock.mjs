// 中-4：雙實例防護。同一 DB 檔同時只允許一個 server 程序：
// 啟動時以 `<dbFile>.lock`（O_EXCL 建立，內容 JSON {pid, port, started_at,
// heartbeat_at}）取得所有權，心跳定期更新；正常關閉時刪除。
// Stale 處理：持有 pid 已不存在 → 接管；內容損壞且 mtime 逾 staleMs →
// 接管（新鮮損壞檔視為另一實例寫入中，不搶）；pid 存活 → 拒絕並提示
// 既有實例 pid/port，避免第二實例共用 DB/附件/自動備份排程。
import {
  closeSync, mkdirSync, openSync, readFileSync, renameSync,
  rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { AppError } from './errors.mjs';

export const INSTANCE_LOCK_STALE_MS = 5 * 60 * 1000;

function defaultIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM'; // 存在但無權限訊號
  }
}

/**
 * 取得實例 lock。dbFile 為 :memory:/空值時回傳 no-op handle。
 * @returns {{ path: string|null, takeover: boolean, setPort(port:number):void,
 *             heartbeat():void, release():void }}
 */
export function acquireInstanceLock(dbFile, {
  pid = process.pid,
  isAlive = defaultIsAlive,
  staleMs = INSTANCE_LOCK_STALE_MS,
  now = () => new Date(),
} = {}) {
  if (!dbFile || dbFile === ':memory:') {
    return { path: null, takeover: false, setPort() {}, heartbeat() {}, release() {} };
  }
  const lockPath = `${resolve(dbFile)}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });
  let takeover = false;
  let port = null;

  const payload = () => JSON.stringify({
    pid, port, started_at: startedAt, heartbeat_at: now().toISOString(),
  });
  const startedAt = now().toISOString();

  // v1.18.4：setPort/heartbeat 改原子替換（同目錄 tmp 檔寫滿後 rename），
  // 避免並行讀取者讀到半截 JSON 而誤判 CONFLICT（須等 stale 或手刪）。
  // Windows 上 renameSync 經 MoveFileEx(REPLACE_EXISTING) 可覆寫既有檔。
  let tmpCounter = 0;
  const writeAtomic = () => {
    const tmpPath = `${lockPath}.tmp-${pid}-${tmpCounter++}`;
    try {
      writeFileSync(tmpPath, payload());
      renameSync(tmpPath, lockPath);
    } catch (err) {
      try { rmSync(tmpPath, { force: true }); } catch { /* 清理失敗不掩蓋原錯誤 */ }
      throw err;
    }
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try { writeSync(fd, payload()); } finally { closeSync(fd); }
      let released = false;
      return {
        path: lockPath,
        takeover,
        setPort(nextPort) {
          port = nextPort;
          if (!released) { try { writeAtomic(); } catch { /* 心跳下次補 */ } }
        },
        heartbeat() {
          if (released) return;
          try {
            // 只更新自己的 lock（pid 相符才寫，避免覆寫接管者）。
            const current = JSON.parse(readFileSync(lockPath, 'utf8'));
            if (Number(current.pid) === pid) writeAtomic();
          } catch { /* lock 已被接管/刪除：不重建，避免雙寫 */ }
        },
        release() {
          if (released) return;
          released = true;
          try {
            const current = JSON.parse(readFileSync(lockPath, 'utf8'));
            if (Number(current.pid) === pid) rmSync(lockPath, { force: true });
          } catch {
            // 內容損壞或已不存在：僅在 mtime 逾 stale 時清掉，避免刪到新實例的 lock。
            // 保守策略殘留情境：若 lock 恰在 release 前損壞且未逾 stale，
            // 檔案會殘留；下次啟動視為新鮮損壞拒絕（CONFLICT），須等逾
            // staleMs 自動接管或手動刪除。此為刻意取捨，寧可擋啟動不誤刪
            // 可能屬於新實例的 lock。原子寫入後損壞機率已大幅降低。
            try {
              if (Date.now() - statSync(lockPath).mtimeMs > staleMs) {
                rmSync(lockPath, { force: true });
              }
            } catch { /* 已不存在 */ }
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }

    // lock 已存在：判斷持有者是否仍存活 / 是否 stale。
    let holder = null;
    let mtimeMs = 0;
    try { mtimeMs = statSync(lockPath).mtimeMs; } catch { continue; } // 剛被釋放，重試
    try { holder = JSON.parse(readFileSync(lockPath, 'utf8')); } catch { holder = null; }
    const holderPid = Number(holder?.pid);
    const holderAlive = Number.isInteger(holderPid) && holderPid > 0 && isAlive(holderPid);
    const corruptStale = !holder && (now().getTime() - mtimeMs > staleMs);
    if (holderAlive && !corruptStale) {
      throw new AppError(
        `此資料庫已有另一個進銷存實例在執行（pid ${holderPid}`
        + `${holder?.port ? `，http://127.0.0.1:${holder.port}/` : ''}），`
        + '請改用既有視窗，不要重複啟動；若確定該程序已結束，請刪除 lock 檔後再啟動：'
        + lockPath,
        'CONFLICT',
        { lock_path: lockPath, holder_pid: holderPid, holder_port: holder?.port ?? null },
      );
    }
    if (!holder && !corruptStale) {
      throw new AppError(
        `偵測到未完成的啟動 lock（${lockPath}），可能另一實例正在啟動；`
        + '請稍候再試，若持續發生且確定無其他實例，請刪除該檔後再啟動。',
        'CONFLICT',
        { lock_path: lockPath },
      );
    }
    // 死 pid 或損壞逾時：原子改名搶下 stale lock，避免兩邊同時接管。
    const stalePath = `${lockPath}.stale-${pid}-${attempt}`;
    try {
      renameSync(lockPath, stalePath);
    } catch {
      continue; // 已被他人接管/釋放，重試判斷
    }
    rmSync(stalePath, { force: true });
    takeover = true;
  }
  throw new AppError(
    `無法取得實例 lock（${lockPath}），請確認沒有其他實例執行後再啟動。`,
    'CONFLICT',
    { lock_path: lockPath },
  );
}

export function instanceLockPath(dbFile) {
  return dbFile && dbFile !== ':memory:' ? `${resolve(dbFile)}.lock` : null;
}


// HTTP 伺服器進入點：綁定 127.0.0.1、提供 REST API 與靜態前端檔案。
//
// 啟動方式：node server.mjs [port]
//   - 預設 port 3847；EADDRINUSE 時自動重試 port+1，最多 20 次
//   - 僅綁定 127.0.0.1（不對外開放）
//   - 靜態檔從 public/ 與 shared/ 提供，並防止路徑遍歷

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouter } from './src/http/router.mjs';
import { createRoutes, sendJson, sendError } from './src/http/routes.mjs';
import { createAuthRoutes, parseSessionCookie, setSessionCookie } from './src/http/auth-routes.mjs';
import { openDb, migrate, writeAudit } from './src/db.mjs';
import { isSetupRequired, validateSession } from './src/auth.mjs';
import { runAuthContext } from './src/auth-context.mjs';
import * as productsRepo from './src/repo/products.mjs';
import * as partiesRepo from './src/repo/parties.mjs';
import * as purchasesRepo from './src/repo/purchases.mjs';
import * as salesRepo from './src/repo/sales.mjs';
import * as statementsRepo from './src/repo/statements.mjs';
import * as statsRepo from './src/repo/stats.mjs';
import * as inventoryAdjustmentsRepo from './src/repo/inventory-adjustments.mjs';
import * as paymentsRepo from './src/repo/payments.mjs';
import * as returnsRepo from './src/repo/returns.mjs';
import * as reportsRepo from './src/repo/reports.mjs';
import * as customerPricesRepo from './src/repo/customer-prices.mjs';
import * as attachmentsRepo from './src/repo/attachments.mjs';
import * as printRepo from './src/repo/print.mjs';
import {
  reconcileAttachmentsOnStartup, startAutoBackupScheduler, sweepOrphanAttachmentsOnStartup,
} from './src/backup.mjs';
import { detectSeedData } from './src/seed.mjs';
import { acquireInstanceLock } from './src/instance-lock.mjs';

// 檢查 node:sqlite 是否可用（需要 Node.js v22+）
try {
  await import('node:sqlite');
} catch {
  console.error('╔══════════════════════════════════════════════════════════════╗');
  console.error('║  錯誤：本程式需要 Node.js v22+（因為使用 node:sqlite）          ║');
  console.error('║  目前版本：' + process.version.padEnd(42) + '║');
  console.error('║                                                                  ║');
  console.error('║  請執行：                                                        ║');
  console.error('║    powershell -ExecutionPolicy Bypass -File scripts/make-runtime.ps1 ║');
  console.error('║  或安裝 Node.js v22 以上後重新啟動。                              ║');
  console.error('╚══════════════════════════════════════════════════════════════╝');
  process.exit(1);
}

const __dirname = resolve(fileURLToPath(import.meta.url), '..');

const DEFAULT_PORT = 3847;
const MAX_PORT_RETRIES = 20;
const HOST = '127.0.0.1';

// 靜態檔允許的根目錄與特定公開共用檔
const PUBLIC_ROOT = resolve(__dirname, 'public');
const SHARED_ROOT = resolve(__dirname, 'shared');
const ERRORS_FILE = resolve(__dirname, 'src', 'errors.mjs');

/** 組合所有 repo 模組成單一物件。 */
function createRepo(db) {
  return {
    ...productsRepo,
    ...partiesRepo,
    ...purchasesRepo,
    ...salesRepo,
    ...statementsRepo,
    ...statsRepo,
    ...inventoryAdjustmentsRepo,
    ...paymentsRepo,
    ...returnsRepo,
    ...reportsRepo,
    ...customerPricesRepo,
    ...attachmentsRepo,
    ...printRepo,
  };
}

/** 建立純 HTTP handler（方便測試直接呼叫）。 */
export function createApp({ db }) {
  const repo = createRepo(db);
  const router = createRouter();
  createRoutes({ router, repo, db });
  createAuthRoutes({ router, db });

  // F-1：handler 最外層例外邊界。守門段（router/cookie/session/DB）任何例外
  // 都回 500 通用錯誤，不可成為 unhandled rejection 打掛程序。
  return async (req, res) => {
    try {
      await handleRequest(req, res);
    } catch (err) {
      sendError(res, err);
    }
  };

  async function handleRequest(req, res) {
    // 安全標頭：API 回應含帳務資料，不可被快取/框入/嗅探。
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    if (String(req.url ?? '').startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    // Host 守門（DNS rebinding 防護）：本機服務只接受 loopback Host。
    if (!isLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { error: '拒絕非本機來源存取。' });
      return;
    }
    const origin = req.headers.origin;
    if (origin && !isAllowedLocalOrigin(origin, req.headers.host)) {
      sendJson(res, 403, { error: '拒絕跨來源存取本機進銷存資料。' });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const pathname = String(req.url ?? '/').split('?')[0];

    // D1：/api/* 驗證守門（唯一分派點）。未登入回 401、權限不足回 403；
    // 401（無工作階段／逾時）不寫稽核，避免前端探測造成紀錄氾濫，
    // 403（角色不足）與登入事件則寫入 audit_log。
    if (pathname.startsWith('/api/')) {
      const match = router.match(req.method, req.url);

      // 公開端點：健康檢查、狀態查詢、首次設定、登入、登出。
      if (match?.roles === 'public') {
        const token = parseSessionCookie(req);
        const validated = validateSession(db, token);
        if (validated) {
          req.user = validated.user;
          req.session = validated.session;
        }
        try {
          await runAuthContext(req.user ?? null, () => match.handler(req, res, match.params));
        } catch (err) {
          sendError(res, err);
        }
        return;
      }

      // D1-6：尚未建立任何使用者時，除登入／設定端點外一律拒絕。
      if (isSetupRequired(db)) {
        sendJson(res, 409, { error: '尚未建立管理者帳號，請先完成首次設定。', details: { code: 'SETUP_REQUIRED' } });
        return;
      }

      const token = parseSessionCookie(req);
      const validated = validateSession(db, token);
      if (!validated) {
        sendJson(res, 401, { error: '請先登入。' });
        return;
      }
      req.user = validated.user;
      req.session = validated.session;
      // 滑動續期：token 不變，重發 Cookie 更新 Max-Age。
      setSessionCookie(res, token, (Date.parse(validated.session.expires_at) - Date.now()) / 1000);

      // 強制變更密碼期間，只放行變更密碼、查詢自己、登出與狀態查詢。
      if (validated.user.password_must_change) {
        const allowed = new Set([
          'POST /api/auth/change-password',
          'GET /api/auth/me',
          'POST /api/auth/logout',
          'GET /api/auth/status',
        ]);
        if (!allowed.has(`${req.method} ${pathname}`)) {
          sendJson(res, 403, { error: '請先變更密碼再繼續操作。', details: { code: 'PASSWORD_CHANGE_REQUIRED' } });
          return;
        }
      }

      if (!match) {
        sendJson(res, 404, { error: '找不到此路徑' });
        return;
      }

      // 角色檢查：路由有指定 roles 則用之；否則 GET 限登入者、寫入限 operator 以上。
      const roles = match.roles ?? (req.method === 'GET'
        ? ['admin', 'operator', 'reader']
        : ['admin', 'operator']);
      if (!roles.includes(req.user.role)) {
        try {
          writeAudit(db, {
            action: 'forbidden',
            table: 'api',
            note: `${req.method} ${pathname}：角色 ${req.user.role} 無權限。`,
            userId: req.user.id,
          });
        } catch (err) {
          console.error('403 稽核寫入失敗（不影響拒絕回應）：', err);
        }
        sendJson(res, 403, { error: '此帳號沒有執行此操作的權限。' });
        return;
      }

      try {
        await runAuthContext(req.user, () => match.handler(req, res, match.params));
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    const match = router.match(req.method, req.url);
    if (match) {
      try {
        await match.handler(req, res, match.params);
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    // 靜態檔（GET / 及 /public/*, /shared/*）
    if (req.method === 'GET') {
      serveStatic(req, res);
      return;
    }

    sendJson(res, 404, { error: '找不到此路徑' });
  }
}

/** Host 標頭是否為 loopback（127.0.0.1/localhost/::1，可帶 port）。 */
function isLoopbackHost(hostHeader) {
  if (!hostHeader) return false;
  try {
    const { hostname } = new URL(`http://${hostHeader}`);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  } catch {
    return false;
  }
}

/** 只允許同一個 loopback origin，避免任意網站讀寫 localhost API。 */
function isAllowedLocalOrigin(origin, hostHeader = '') {
  try {
    const originUrl = new URL(origin);
    const hostUrl = new URL(`http://${hostHeader}`);
    const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
    return originUrl.protocol === 'http:'
      && loopback.has(originUrl.hostname)
      && loopback.has(hostUrl.hostname)
      && originUrl.origin === hostUrl.origin;
  } catch {
    return false;
  }
}

/** 嘗試讀取單一檔案並輸出回應；成功回傳 true。 */
function sendStaticFile(res, target) {
  try {
    // 低8：public/shared 內的 symlink 一律不跟隨（即使指向根目錄內），
    // 避免部署目錄被放入連結後外洩外部檔案；realpath 前綴檢查為第二道。
    if (lstatSync(target).isSymbolicLink()) return false;
    const stat = statSync(target);
    if (stat.isFile()) {
      const content = readFileSync(target);
      const ext = target.slice(target.lastIndexOf('.'));
      const mime = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8` });
      res.end(content);
      return true;
    }
  } catch {
    // 檔案不存在
  }
  return false;
}

/** 提供靜態檔，防止路徑遍歷。 */
function serveStatic(req, res) {
  let pathname = String(req.url ?? '/').split('?')[0];
  if (pathname === '/') pathname = '/index.html';

  // 共用錯誤類別（瀏覽器載入 /shared/domain.mjs 時會依賴 /src/errors.mjs）
  if (pathname === '/src/errors.mjs') {
    if (sendStaticFile(res, ERRORS_FILE)) return;
    sendJson(res, 404, { error: '找不到此檔案' });
    return;
  }

  // 對應根目錄：/shared/* → shared/，其餘 → public/
  const isShared = pathname.startsWith('/shared/');
  const root = isShared ? SHARED_ROOT : PUBLIC_ROOT;
  const relPath = isShared ? pathname.slice('/shared/'.length) : pathname.slice(1);
  const target = resolve(root, relPath);

  // 路徑遍歷防護：解析後必須仍在根目錄內，且實體路徑（解 symlink 後）亦然。
  let realTarget = null;
  let realRoot = root;
  try {
    realTarget = realpathSync(target);
    realRoot = realpathSync(root);
  } catch { /* 檔案不存在，走 404 */ }
  if (realTarget
    && (realTarget.startsWith(realRoot + sep) || realTarget === realRoot)
    && (target.startsWith(root + sep) || target === root)
    && sendStaticFile(res, realTarget)) {
    return;
  }

  sendJson(res, 404, { error: '找不到此檔案' });
}

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

let processGuardsInstalled = false;
/**
 * 全域例外防護（F-1）：未捕捉 rejection/exception 只記錄不退出，
 * 避免單一壞請求或背景工作打掛整個本機服務。handler 本身已有例外邊界，
 * 此為最後防線；錯誤仍完整寫入 console 供追蹤。
 */
export function installProcessGuards() {
  if (processGuardsInstalled) return;
  processGuardsInstalled = true;
  process.on('unhandledRejection', (err) => {
    console.error('未處理的 promise rejection（程序繼續運行）：', err);
  });
  process.on('uncaughtException', (err) => {
    console.error('未捕捉的例外（程序繼續運行）：', err);
  });
}

/** 啟動伺服器：EADDRINUSE 時重試 port+1，最多 MAX_PORT_RETRIES 次。 */
export async function startServer({
  dbFile = resolve(__dirname, 'data', 'inventory.db'),
  port = DEFAULT_PORT,
  openBrowser = true,
  autoBackup = true,
} = {}) {
  // 中-4：同一 DB 只允許一個實例（lock file＋心跳，stale 自動接管）；
  // 第二實例直接拒絕並提示既有 port，不再 port+1 共用同一 DB。
  const instanceLock = acquireInstanceLock(dbFile);
  if (instanceLock.takeover) {
    console.warn(`[警告] 偵測到已結束實例的殘留 lock，已接管：${instanceLock.path}`);
  }
  const lockHeartbeat = setInterval(() => instanceLock.heartbeat(), 30_000);
  lockHeartbeat.unref?.();
  let db;
  try {
    db = openDb(dbFile);
  } catch (err) {
    clearInterval(lockHeartbeat);
    instanceLock.release();
    throw err;
  }

  // N1 啟動對帳：還原/重設曾在 DB 交易與附件目錄切換之間中斷時，
  // 依 pending marker/孤兒目錄補完成或回滾切換（警示由對帳函式輸出）。
  reconcileAttachmentsOnStartup(db);

  // M-6 啟動孤兒掃描：清除系統命名且無 DB 紀錄的附件孤兒檔（上傳崩潰、
  // 刪檔失敗殘留）與過期還原暫存目錄，逐項留 log，不擋啟動。
  sweepOrphanAttachmentsOnStartup(db);

  // D8：冪等鍵保留至少 7 天，啟動時清除 30 天前紀錄。
  db.prepare("delete from idempotency_keys where created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')").run();

  // D2：啟動時絕不自動灌入示範資料；若庫內仍有示範資料，每次啟動都要在
  // console 警示示範筆數與已鎖定對帳單的往來對象／期間（總覽頁另有警示）。
  const seedWarning = detectSeedData(db);
  if (seedWarning.present) {
    const c = seedWarning.counts;
    console.warn(
      `[警告] 資料庫含有示範資料：商品 ${c.products} 筆、供應商 ${c.suppliers} 筆、客戶 ${c.customers} 筆、`
      + `進貨 ${c.purchases} 筆、銷貨 ${c.sales} 筆、對帳單 ${c.statements} 筆。`
      + '請以 node scripts/clear-seed.mjs 清除後再正式使用。',
    );
    for (const stmt of seedWarning.locked_statements) {
      console.warn(
        `[警告] 示範對帳單 ${stmt.doc_no}（${stmt.type}，對象 id ${stmt.party_id}）已開立，`
        + `鎖定 ${stmt.period_start}～${stmt.period_end}（狀態：${stmt.status}）。`,
      );
    }
  }

  // D14：自動備份排程（啟動檢查＋每小時檢查，滿 24 小時備份）。
  const backupTimer = autoBackup ? startAutoBackupScheduler(db) : null;
  installProcessGuards();
  const app = createApp({ db });
  const server = createServer(app);
  // DoS 基本防護：慢速標頭/慢速請求不可無限佔用連線（本機使用，門檻寬鬆；
  // requestTimeout 須容納 2 GiB 還原上傳，故設 10 分鐘）。
  server.headersTimeout = 15_000;
  server.requestTimeout = 600_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 100;
  server.on('clientError', (err, socket) => {
    // 畸形 HTTP 請求（壞標頭等）只斷該連線，不影響程序。
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else socket.destroy();
    } catch { /* 連線已斷 */ }
  });

  let currentPort = port;
  let lastError;

  for (let attempt = 0; attempt < MAX_PORT_RETRIES; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(currentPort, HOST, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      if (err.code === 'EADDRINUSE') {
        currentPort++;
        continue;
      }
      clearInterval(lockHeartbeat);
      instanceLock.release();
      try { db.close(); } catch { /* ignore */ }
      throw err;
    }
  }

  if (lastError) {
    clearInterval(lockHeartbeat);
    instanceLock.release();
    try { db.close(); } catch { /* ignore */ }
    throw lastError;
  }

  // 取得實際綁定的 port（port 0 時由 OS 指派）
  const address = server.address();
  const actualPort = typeof address === 'string' ? currentPort : address.port;
  instanceLock.setPort(actualPort); // 中-4：第二實例提示既有 port

  if (openBrowser) {
    const url = `http://${HOST}:${actualPort}/`;
    try {
      if (process.platform === 'win32') {
        spawn('cmd', ['/c', 'start', '', url], {
          detached: true,
          stdio: 'ignore',
        });
      } else if (process.platform === 'darwin') {
        spawn('open', [url], { detached: true, stdio: 'ignore' });
      } else {
        spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      }
    } catch {
      // 開啟瀏覽器失敗不影響伺服器
    }
  }

  return {
    server,
    port: actualPort,
    close: () => new Promise((resolve) => {
      if (backupTimer) clearInterval(backupTimer);
      clearInterval(lockHeartbeat);
      server.close(() => {
        try { db.close(); } catch { /* ignore */ }
        instanceLock.release();
        resolve();
      });
    }),
  };
}

// 直接執行時啟動伺服器（Windows 路徑格式與 file:// URL 不完全相同，
// 所以以 argv[1] 是否為本檔路徑來判斷）
const scriptPath = process.argv[1] || '';
if (scriptPath.toLowerCase().endsWith('server.mjs')) {
  const cliPort = Number(process.argv[2]) || DEFAULT_PORT;
  startServer({ port: cliPort }).then(({ port }) => {
    console.log(`伺服器已啟動：http://${HOST}:${port}/`);
  }).catch((err) => {
    console.error('啟動失敗：', err.message);
    process.exit(1);
  });
}

// HTTP 伺服器進入點：綁定 127.0.0.1、提供 REST API 與靜態前端檔案。
//
// 啟動方式：node server.mjs [port]
//   - 預設 port 3847；EADDRINUSE 時自動重試 port+1，最多 20 次
//   - 僅綁定 127.0.0.1（不對外開放）
//   - 靜態檔從 public/ 與 shared/ 提供，並防止路徑遍歷

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouter } from './src/http/router.mjs';
import { createRoutes, sendJson, sendError } from './src/http/routes.mjs';
import { openDb, migrate } from './src/db.mjs';
import * as productsRepo from './src/repo/products.mjs';
import * as partiesRepo from './src/repo/parties.mjs';
import * as purchasesRepo from './src/repo/purchases.mjs';
import * as salesRepo from './src/repo/sales.mjs';
import * as statementsRepo from './src/repo/statements.mjs';
import * as statsRepo from './src/repo/stats.mjs';
import * as inventoryAdjustmentsRepo from './src/repo/inventory-adjustments.mjs';
import { detectSeedData } from './src/seed.mjs';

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
  };
}

/** 建立純 HTTP handler（方便測試直接呼叫）。 */
export function createApp({ db }) {
  const repo = createRepo(db);
  const router = createRouter();
  createRoutes({ router, repo, db });

  return async (req, res) => {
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
  };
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
  let pathname = req.url.split('?')[0];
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

  // 路徑遍歷防護：解析後必須仍在根目錄內
  if ((target.startsWith(root + sep) || target === root) && sendStaticFile(res, target)) {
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

/** 啟動伺服器：EADDRINUSE 時重試 port+1，最多 MAX_PORT_RETRIES 次。 */
export async function startServer({
  dbFile = resolve(__dirname, 'data', 'inventory.db'),
  port = DEFAULT_PORT,
  openBrowser = true,
} = {}) {
  const db = openDb(dbFile);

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

  const app = createApp({ db });
  const server = createServer(app);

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
      throw err;
    }
  }

  if (lastError) throw lastError;

  // 取得實際綁定的 port（port 0 時由 OS 指派）
  const address = server.address();
  const actualPort = typeof address === 'string' ? currentPort : address.port;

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
    close: () => new Promise((resolve) => server.close(() => {
      try { db.close(); } catch { /* ignore */ }
      resolve();
    })),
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

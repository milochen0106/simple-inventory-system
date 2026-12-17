// 身分驗證相關 API 路由（D1，Sprint 2）。
//
// 公開端點（不需登入）：GET /api/health、GET /api/auth/status、
// POST /api/auth/setup、POST /api/auth/login、POST /api/auth/logout。
// 其餘端點由 server.mjs 的守門驗證工作階段後才分派；角色限制見 opts.roles。
import { AppError } from '../errors.mjs';
import { readJsonBody, sendJson } from './routes.mjs';
import {
  changePassword,
  createUser,
  deleteUser,
  getUserById,
  isSetupRequired,
  listSessions,
  listUsers,
  login,
  logout,
  publicUser,
  resetPasswordByAdmin,
  revokeSession,
  setupFirstAdmin,
  unlockUser,
  updateUser,
  validateSession,
  IDLE_TIMEOUT_MS,
} from '../auth.mjs';

const SESSION_COOKIE = 'session';

/** 從 Cookie 標頭解析工作階段 token。畸形跳脫視為無 token（F-1，不可 crash）。 */
export function parseSessionCookie(req) {
  const header = req.headers?.cookie ?? '';
  for (const part of String(header).split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === SESSION_COOKIE) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** 以 HttpOnly Cookie 下發工作階段（本機 http，故不設 Secure；SameSite=Lax）。 */
export function setSessionCookie(res, token, maxAgeSeconds) {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

/** 清除工作階段 Cookie。 */
export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
}

/** 註冊身分驗證路由。db 由 server.mjs 傳入；守門在 server.mjs。 */
export function createAuthRoutes({ router, db }) {
  // ---------- 公開：健康檢查 ----------
  router.add('GET', '/api/health', async (req, res) => {
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: 'public' });

  // ---------- 公開：狀態（前端判斷顯示設定頁、登入頁或主程式） ----------
  router.add('GET', '/api/auth/status', async (req, res) => {
    const token = parseSessionCookie(req);
    const session = validateSession(db, token);
    sendJson(res, 200, {
      data: {
        setup_required: isSetupRequired(db),
        authenticated: session != null,
        user: session ? session.user : null,
      },
    });
  }, { roles: 'public' });

  // ---------- 公開：首次設定（僅 users 為空時可用） ----------
  router.add('POST', '/api/auth/setup', async (req, res) => {
    const body = await readJsonBody(req);
    const user = setupFirstAdmin(db, { username: body.username, password: body.password });
    sendJson(res, 200, { data: { user } });
  }, { roles: 'public' });

  // ---------- 公開：登入 ----------
  router.add('POST', '/api/auth/login', async (req, res) => {
    const body = await readJsonBody(req);
    const { user, token } = login(db, { username: body.username, password: body.password });
    setSessionCookie(res, token, IDLE_TIMEOUT_MS / 1000);
    sendJson(res, 200, { data: { user, password_must_change: user.password_must_change } });
  }, { roles: 'public' });

  // ---------- 公開：登出（無有效工作階段時亦成功） ----------
  router.add('POST', '/api/auth/logout', async (req, res) => {
    logout(db, parseSessionCookie(req));
    clearSessionCookie(res);
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: 'public' });

  // ---------- 目前使用者 ----------
  router.add('GET', '/api/auth/me', async (req, res) => {
    sendJson(res, 200, { data: { user: publicUser(getUserById(db, req.user.id)) } });
  });

  // ---------- 自行變更密碼（所有角色皆可變更自己的密碼） ----------
  router.add('POST', '/api/auth/change-password', async (req, res) => {
    const body = await readJsonBody(req);
    changePassword(db, req.user.id, {
      currentPassword: body.current_password,
      newPassword: body.new_password,
    }, req.session.id);
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: ['admin', 'operator', 'reader'] });

  // ---------- 工作階段列表（管理者看全部，一般使用者只看自己的） ----------
  router.add('GET', '/api/auth/sessions', async (req, res) => {
    const admin = req.user.role === 'admin';
    sendJson(res, 200, { data: listSessions(db, { admin, userId: req.user.id }) });
  });

  // ---------- 撤銷工作階段（管理者可撤銷任何人；一般使用者只可撤銷自己的；
  // 角色檢查在 handler 內以擁有權判斷，故三種角色皆可呼叫） ----------
  router.add('DELETE', '/api/auth/sessions/:id', async (req, res, params) => {
    const sessionId = Number(params.id);
    if (!Number.isInteger(sessionId)) throw new AppError('工作階段 id 必須是整數。', 'BAD_REQUEST');
    if (req.user.role !== 'admin') {
      const own = db.prepare('select id from sessions where id = ? and user_id = ?').get(sessionId, req.user.id);
      if (!own) throw new AppError('找不到此工作階段。', 'NOT_FOUND', { sessionId });
    }
    revokeSession(db, sessionId, req.user.id);
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: ['admin', 'operator', 'reader'] });

  // ---------- 使用者管理（限管理者） ----------
  router.add('GET', '/api/users', async (req, res) => {
    sendJson(res, 200, { data: listUsers(db) });
  }, { roles: ['admin'] });

  router.add('POST', '/api/users', async (req, res) => {
    const body = await readJsonBody(req);
    const user = createUser(db, {
      username: body.username,
      password: body.password,
      role: body.role ?? 'operator',
    }, req.user.id);
    sendJson(res, 200, { data: { user } });
  }, { roles: ['admin'] });

  router.add('PUT', '/api/users/:id', async (req, res, params) => {
    const id = Number(params.id);
    if (!Number.isInteger(id)) throw new AppError('使用者 id 必須是整數。', 'BAD_REQUEST');
    const body = await readJsonBody(req);
    const user = updateUser(db, req.user.id, id, { role: body.role, is_active: body.is_active });
    sendJson(res, 200, { data: { user } });
  }, { roles: ['admin'] });

  router.add('DELETE', '/api/users/:id', async (req, res, params) => {
    const id = Number(params.id);
    if (!Number.isInteger(id)) throw new AppError('使用者 id 必須是整數。', 'BAD_REQUEST');
    deleteUser(db, req.user.id, id);
    sendJson(res, 200, { data: { ok: true } });
  }, { roles: ['admin'] });

  router.add('POST', '/api/users/:id/reset-password', async (req, res, params) => {
    const id = Number(params.id);
    if (!Number.isInteger(id)) throw new AppError('使用者 id 必須是整數。', 'BAD_REQUEST');
    const { tempPassword } = resetPasswordByAdmin(db, req.user.id, id);
    sendJson(res, 200, { data: { temp_password: tempPassword } });
  }, { roles: ['admin'] });

  router.add('POST', '/api/users/:id/unlock', async (req, res, params) => {
    const id = Number(params.id);
    if (!Number.isInteger(id)) throw new AppError('使用者 id 必須是整數。', 'BAD_REQUEST');
    const user = unlockUser(db, req.user.id, id);
    sendJson(res, 200, { data: { user } });
  }, { roles: ['admin'] });
}

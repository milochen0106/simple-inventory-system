// 身分驗證與授權核心（D1，Sprint 2）。
//
// 只用 Node.js 內建模組（node:crypto），零 npm 依賴。
// 密碼雜湊：scrypt N=16384、r=8、p=1，鹽 64 位元組、雜湊 64 位元組，定時安全比較。
// 工作階段：存於 SQLite sessions 表；token 本身只出現在 HttpOnly Cookie，
// 資料庫只存其 SHA-256；閒置逾時 8 小時（滑動續期），絕對上限 24 小時。
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { AppError } from './errors.mjs';
import { nowIso, tx, writeAudit } from './db.mjs';

export const ROLES = ['admin', 'operator', 'reader'];
export const IDLE_TIMEOUT_MS = 8 * 60 * 60 * 1000;
export const ABSOLUTE_MAX_MS = 24 * 60 * 60 * 1000;
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 256;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SALT_BYTES = 64;
const HASH_BYTES = 64;

/** 帳號名稱正規化：去空白、轉小寫（登入時不區分大小寫）。 */
export function normalizeUsername(username) {
  return String(username ?? '').trim().toLowerCase();
}

function validateUsername(username) {
  const name = normalizeUsername(username);
  if (!name || name.length > 32 || /\s/.test(name)) {
    throw new AppError('使用者名稱不可空白、不可含空白字元，且長度不可超過 32 字元。', 'BAD_REQUEST', { username });
  }
  return name;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new AppError(`密碼長度至少 ${MIN_PASSWORD_LENGTH} 字元。`, 'BAD_REQUEST');
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new AppError(`密碼長度不可超過 ${MAX_PASSWORD_LENGTH} 字元。`, 'BAD_REQUEST');
  }
  return password;
}

function validateRole(role) {
  if (!ROLES.includes(role)) {
    throw new AppError(`角色必須是 ${ROLES.join('、')} 其中之一。`, 'BAD_REQUEST', { role });
  }
  return role;
}

/** scrypt 雜湊：回傳 { hash, salt }（皆為 hex 字串）。 */
export function hashPassword(password, saltHex = null) {
  const salt = saltHex ?? randomBytes(SALT_BYTES).toString('hex');
  const hash = scryptSync(password, Buffer.from(salt, 'hex'), HASH_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return { hash: hash.toString('hex'), salt };
}

/** 定時安全比較密碼；雜湊格式異常時一律視為不符（不洩漏原因）。 */
export function verifyPassword(password, saltHex, hashHex) {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) return false;
  try {
    const expected = Buffer.from(String(hashHex), 'hex');
    const actual = scryptSync(String(password), Buffer.from(String(saltHex), 'hex'), HASH_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

// 帳號不存在/停用時跑一次等成本 scrypt，避免以回應時間洩漏帳號存在性。
const DUMMY_SALT_HEX = '00'.repeat(SALT_BYTES);
const DUMMY_HASH_HEX = '00'.repeat(HASH_BYTES);

/** 工作階段 token 的 SHA-256（hex）；token 本身絕不存入資料庫。 */
export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

/** 是否尚未建立任何使用者（首次設定狀態）。 */
export function isSetupRequired(db) {
  return Number(db.prepare('select count(*) as c from users').get().c) === 0;
}

export function getUserByUsername(db, username) {
  return db.prepare('select * from users where username = ?').get(normalizeUsername(username)) ?? null;
}

export function getUserById(db, id) {
  return db.prepare('select * from users where id = ?').get(id) ?? null;
}

/** 去除密碼雜湊與鹽的公開使用者物件。 */
export function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    is_active: Number(row.is_active),
    password_must_change: Number(row.password_must_change),
    failed_attempts: Number(row.failed_attempts),
    locked_until: row.locked_until,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listUsers(db) {
  return db.prepare('select * from users order by id').all().map(publicUser);
}

function insertUser(db, { username, password, role }) {
  const { hash, salt } = hashPassword(password);
  const at = nowIso();
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO users (username, password_hash, salt, role, is_active, password_must_change,
                        failed_attempts, locked_until, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, 0, 0, NULL, ?, ?)`,
  ).run(username, hash, salt, role, at, at);
  return Number(lastInsertRowid);
}

/**
 * 首次設定：建立第一位管理者。users 表已有使用者時拒絕（避免覆寫既有帳號）。
 * 首次設定不設密碼以外的預設值，也絕不內建預設帳號密碼。
 */
export function setupFirstAdmin(db, { username, password }) {
  const name = validateUsername(username);
  validatePassword(password);
  if (!isSetupRequired(db)) {
    throw new AppError('管理者帳號已建立，不可重複執行首次設定。', 'CONFLICT');
  }
  return tx(db, () => {
    const id = insertUser(db, { username: name, password, role: 'admin' });
    writeAudit(db, { action: 'create', table: 'users', recordId: id, after: { username: name, role: 'admin' }, note: '首次設定建立管理者。', userId: id });
    return publicUser(getUserById(db, id));
  });
}

/** 管理者建立使用者（帳號、密碼、角色皆由管理者指定）。 */
export function createUser(db, { username, password, role }, actorId) {
  const name = validateUsername(username);
  validatePassword(password);
  const validRole = validateRole(role ?? 'operator');
  if (getUserByUsername(db, name)) {
    throw new AppError(`使用者名稱「${name}」已存在。`, 'CONFLICT', { username: name });
  }
  return tx(db, () => {
    const id = insertUser(db, { username: name, password, role: validRole });
    writeAudit(db, { action: 'create', table: 'users', recordId: id, after: { username: name, role: validRole }, userId: actorId });
    return publicUser(getUserById(db, id));
  });
}

/** 產生工作階段 token（raw，只回傳一次給呼叫端寫入 Cookie）。 */
export function createSession(db, userId) {
  const token = randomBytes(32).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + IDLE_TIMEOUT_MS).toISOString();
  const at = now.toISOString();
  const { lastInsertRowid } = db.prepare(
    'INSERT INTO sessions (user_id, token_hash, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).run(userId, hashToken(token), at, at, expiresAt);
  return { id: Number(lastInsertRowid), token };
}

/** 撤銷單一工作階段（依 sessions.id）。 */
export function revokeSession(db, sessionId, actorId) {
  const row = db.prepare('select * from sessions where id = ?').get(sessionId);
  if (!row) throw new AppError('找不到此工作階段。', 'NOT_FOUND', { sessionId });
  tx(db, () => {
    db.prepare('delete from sessions where id = ?').run(sessionId);
    writeAudit(db, { action: 'delete', table: 'sessions', recordId: sessionId, before: { user_id: row.user_id }, note: `撤銷使用者 id ${row.user_id} 的工作階段。`, userId: actorId });
  });
  return { ok: true };
}

/** 撤銷某使用者的全部工作階段；exceptSessionId 指定保留的工作階段（密碼變更時保留當次登入）。 */
export function revokeAllSessions(db, userId, exceptSessionId = null) {
  if (exceptSessionId == null) {
    db.prepare('delete from sessions where user_id = ?').run(userId);
  } else {
    db.prepare('delete from sessions where user_id = ? and id != ?').run(userId, exceptSessionId);
  }
}

/** 登出：刪除 token 對應的工作階段（token 不存在時視為已登出，不報錯）。 */
export function logout(db, token) {
  if (!token) return { ok: true };
  const row = db.prepare('select * from sessions where token_hash = ?').get(hashToken(token));
  if (!row) return { ok: true };
  tx(db, () => {
    db.prepare('delete from sessions where id = ?').run(row.id);
    writeAudit(db, { action: 'logout', table: 'sessions', recordId: row.id, userId: row.user_id });
  });
  return { ok: true };
}

/**
 * 登入。失敗時一律回通用訊息「帳號或密碼錯誤。」（不透露帳號是否存在），
 * 只有「帳號已鎖定」例外：明確告知鎖定狀態，因為攻擊者在連續失敗 5 次後
 * 本就可推知帳號存在，且使用者需要知道為何正確密碼也登入失敗。
 */
export function login(db, { username, password }) {
  const name = normalizeUsername(username);
  const user = getUserByUsername(db, name);
  const generic = new AppError('帳號或密碼錯誤。', 'UNAUTHORIZED');

  if (!user || Number(user.is_active) !== 1) {
    verifyPassword(password ?? '', DUMMY_SALT_HEX, DUMMY_HASH_HEX);
    writeAudit(db, { action: 'login_failed', table: 'users', recordId: user?.id ?? null, note: `登入失敗：${user ? '帳號已停用' : '帳號不存在'}（${name}）。`, userId: user?.id ?? null });
    throw generic;
  }

  const now = Date.now();
  if (user.locked_until && Date.parse(user.locked_until) > now) {
    writeAudit(db, { action: 'login_failed', table: 'users', recordId: user.id, note: '登入失敗：帳號鎖定中。', userId: user.id });
    throw new AppError('帳號已暫時鎖定，請稍後再試。', 'FORBIDDEN', { locked_until: user.locked_until });
  }

  if (!verifyPassword(password ?? '', user.salt, user.password_hash)) {
    const failed = Number(user.failed_attempts) + 1;
    tx(db, () => {
      if (failed >= MAX_FAILED_ATTEMPTS) {
        const lockedUntil = new Date(now + LOCK_MINUTES * 60 * 1000).toISOString();
        db.prepare('update users set failed_attempts = ?, locked_until = ?, updated_at = ? where id = ?')
          .run(failed, lockedUntil, nowIso(), user.id);
        writeAudit(db, { action: 'lock', table: 'users', recordId: user.id, note: `連續登入失敗 ${failed} 次，帳號鎖定 ${LOCK_MINUTES} 分鐘。`, userId: user.id });
      } else {
        db.prepare('update users set failed_attempts = ?, updated_at = ? where id = ?')
          .run(failed, nowIso(), user.id);
        writeAudit(db, { action: 'login_failed', table: 'users', recordId: user.id, note: `登入失敗：密碼錯誤（連續 ${failed} 次）。`, userId: user.id });
      }
    });
    throw generic;
  }

  return tx(db, () => {
    db.prepare('update users set failed_attempts = 0, locked_until = NULL, updated_at = ? where id = ?')
      .run(nowIso(), user.id);
    const session = createSession(db, user.id);
    writeAudit(db, { action: 'login', table: 'users', recordId: user.id, userId: user.id });
    const fresh = getUserById(db, user.id);
    return { user: publicUser(fresh), token: session.token, sessionId: session.id };
  });
}

/**
 * 驗證工作階段 token。有效時回傳 { user, session }，並視需要滑動續期；
 * 無效或逾時時回傳 null（逾時的工作階段列會一併刪除）。
 * 滑動續期：expires_at 延為 now + 8 小時，但不超過 created_at + 24 小時；
 * last_seen_at 超過 60 秒未更新時才寫回，避免每次請求都寫入。
 */
export function validateSession(db, token) {
  if (!token) return null;
  const row = db.prepare(
    `select s.*, u.username, u.role, u.is_active, u.password_must_change
       from sessions s join users u on u.id = s.user_id
      where s.token_hash = ?`,
  ).get(hashToken(token));
  if (!row) return null;

  const now = Date.now();
  const createdAt = Date.parse(row.created_at);
  const expiresAt = Date.parse(row.expires_at);
  if (Number(row.is_active) !== 1 || expiresAt <= now || createdAt + ABSOLUTE_MAX_MS <= now) {
    db.prepare('delete from sessions where id = ?').run(row.id);
    return null;
  }

  const newExpires = Math.min(now + IDLE_TIMEOUT_MS, createdAt + ABSOLUTE_MAX_MS);
  // 只在 last_seen 超過 60 秒未更新時寫回，避免每請求一次 UPDATE+fsync（中-3）。
  if (Date.parse(row.last_seen_at) <= now - 60 * 1000) {
    db.prepare('update sessions set last_seen_at = ?, expires_at = ? where id = ?')
      .run(new Date(now).toISOString(), new Date(newExpires).toISOString(), row.id);
  }

  return {
    user: {
      id: row.user_id,
      username: row.username,
      role: row.role,
      password_must_change: Number(row.password_must_change),
    },
    session: {
      id: row.id,
      user_id: row.user_id,
      created_at: row.created_at,
      last_seen_at: new Date(now).toISOString(),
      expires_at: new Date(newExpires).toISOString(),
    },
  };
}

/** 列出工作階段：管理者看全部，一般使用者只看自己的。 */
export function listSessions(db, { admin, userId }) {
  const rows = admin
    ? db.prepare(`select s.id, s.user_id, u.username, s.created_at, s.last_seen_at, s.expires_at
                    from sessions s join users u on u.id = s.user_id order by s.last_seen_at desc`).all()
    : db.prepare(`select s.id, s.user_id, u.username, s.created_at, s.last_seen_at, s.expires_at
                    from sessions s join users u on u.id = s.user_id where s.user_id = ? order by s.last_seen_at desc`).all(userId);
  return rows;
}

/** 使用者自行變更密碼；成功後撤銷全部其他工作階段（保留當次登入）。 */
export function changePassword(db, userId, { currentPassword, newPassword }, currentSessionId) {
  const user = getUserById(db, userId);
  if (!user) throw new AppError('找不到此使用者。', 'NOT_FOUND', { userId });
  if (!verifyPassword(currentPassword ?? '', user.salt, user.password_hash)) {
    // 持 session 線上猜目前密碼比照登入鎖定：累計失敗，達上限鎖帳並撤銷全部 session。
    const failed = Number(user.failed_attempts) + 1;
    tx(db, () => {
      if (failed >= MAX_FAILED_ATTEMPTS) {
        const lockedUntil = new Date(Date.now() + LOCK_MINUTES * 60 * 1000).toISOString();
        db.prepare('update users set failed_attempts = ?, locked_until = ?, updated_at = ? where id = ?')
          .run(failed, lockedUntil, nowIso(), userId);
        revokeAllSessions(db, userId);
        writeAudit(db, { action: 'lock', table: 'users', recordId: userId, note: `變更密碼時目前密碼連續錯誤 ${failed} 次，帳號鎖定 ${LOCK_MINUTES} 分鐘並撤銷全部工作階段。`, userId });
      } else {
        db.prepare('update users set failed_attempts = ?, updated_at = ? where id = ?')
          .run(failed, nowIso(), userId);
        writeAudit(db, { action: 'login_failed', table: 'users', recordId: userId, note: `變更密碼失敗：目前密碼錯誤（連續 ${failed} 次）。`, userId });
      }
    });
    throw new AppError('目前密碼錯誤。', 'UNAUTHORIZED');
  }
  validatePassword(newPassword);
  const { hash, salt } = hashPassword(newPassword);
  tx(db, () => {
    db.prepare('update users set password_hash = ?, salt = ?, password_must_change = 0, failed_attempts = 0, locked_until = NULL, updated_at = ? where id = ?')
      .run(hash, salt, nowIso(), userId);
    revokeAllSessions(db, userId, currentSessionId ?? null);
    writeAudit(db, { action: 'update', table: 'users', recordId: userId, note: '使用者自行變更密碼，並撤銷其他工作階段。', userId });
  });
  return { ok: true };
}

/** 管理者重設他人密碼：產生一次性臨時密碼，強制下次登入變更，並撤銷該帳號全部工作階段。 */
export function resetPasswordByAdmin(db, adminId, targetUserId) {
  const target = getUserById(db, targetUserId);
  if (!target) throw new AppError('找不到此使用者。', 'NOT_FOUND', { userId: targetUserId });
  const tempPassword = randomBytes(9).toString('base64url');
  const { hash, salt } = hashPassword(tempPassword);
  tx(db, () => {
    db.prepare('update users set password_hash = ?, salt = ?, password_must_change = 1, failed_attempts = 0, locked_until = NULL, updated_at = ? where id = ?')
      .run(hash, salt, nowIso(), targetUserId);
    revokeAllSessions(db, targetUserId);
    writeAudit(db, { action: 'reset_password', table: 'users', recordId: targetUserId, note: '管理者重設密碼（一次性臨時密碼，下次登入須變更）。', userId: adminId });
  });
  return { tempPassword };
}

/** 管理者手動解鎖帳號（清除失敗次數與鎖定時間）。 */
export function unlockUser(db, adminId, targetUserId) {
  const target = getUserById(db, targetUserId);
  if (!target) throw new AppError('找不到此使用者。', 'NOT_FOUND', { userId: targetUserId });
  tx(db, () => {
    db.prepare('update users set failed_attempts = 0, locked_until = NULL, updated_at = ? where id = ?')
      .run(nowIso(), targetUserId);
    writeAudit(db, { action: 'unlock', table: 'users', recordId: targetUserId, note: '管理者手動解鎖帳號。', userId: adminId });
  });
  return publicUser(getUserById(db, targetUserId));
}

function countActiveAdmins(db, excludeId = null) {
  const row = excludeId == null
    ? db.prepare("select count(*) as c from users where role = 'admin' and is_active = 1").get()
    : db.prepare("select count(*) as c from users where role = 'admin' and is_active = 1 and id != ?").get(excludeId);
  return Number(row.c);
}

/** 管理者更新使用者（角色、啟用狀態）。不可改自己的角色、不可停用自己、不可停用最後一位啟用的管理者。 */
export function updateUser(db, adminId, targetUserId, { role, is_active }) {
  const target = getUserById(db, targetUserId);
  if (!target) throw new AppError('找不到此使用者。', 'NOT_FOUND', { userId: targetUserId });
  const before = publicUser(target);
  const next = { role: before.role, is_active: before.is_active };
  if (role !== undefined) next.role = validateRole(role);
  if (is_active !== undefined) {
    if (is_active !== 0 && is_active !== 1) throw new AppError('is_active 必須是 0 或 1。', 'BAD_REQUEST');
    next.is_active = is_active;
  }
  if (targetUserId === adminId && next.role !== before.role) {
    throw new AppError('不可變更自己的角色。', 'FORBIDDEN');
  }
  if (targetUserId === adminId && next.is_active === 0) {
    throw new AppError('不可停用自己的帳號。', 'FORBIDDEN');
  }
  if (before.role === 'admin' && next.is_active === 0 && countActiveAdmins(db, targetUserId) === 0) {
    throw new AppError('不可停用最後一位啟用的管理者。', 'CONFLICT');
  }
  if (before.role === 'admin' && next.role !== 'admin' && countActiveAdmins(db, targetUserId) === 0) {
    throw new AppError('不可將最後一位啟用的管理者改為其他角色。', 'CONFLICT');
  }
  return tx(db, () => {
    db.prepare('update users set role = ?, is_active = ?, updated_at = ? where id = ?')
      .run(next.role, next.is_active, nowIso(), targetUserId);
    if (next.is_active === 0) revokeAllSessions(db, targetUserId);
    const after = publicUser(getUserById(db, targetUserId));
    writeAudit(db, { action: 'update', table: 'users', recordId: targetUserId, before, after, userId: adminId });
    return after;
  });
}

/** 管理者刪除使用者。不可刪除自己、不可刪除最後一位啟用的管理者。 */
export function deleteUser(db, adminId, targetUserId) {
  const target = getUserById(db, targetUserId);
  if (!target) throw new AppError('找不到此使用者。', 'NOT_FOUND', { userId: targetUserId });
  if (targetUserId === adminId) {
    throw new AppError('不可刪除自己的帳號。', 'FORBIDDEN');
  }
  if (target.role === 'admin' && Number(target.is_active) === 1 && countActiveAdmins(db, targetUserId) === 0) {
    throw new AppError('不可刪除最後一位啟用的管理者。', 'CONFLICT');
  }
  const before = publicUser(target);
  tx(db, () => {
    db.prepare('delete from users where id = ?').run(targetUserId);
    writeAudit(db, { action: 'delete', table: 'users', recordId: targetUserId, before, after: null, userId: adminId });
  });
  return { ok: true };
}

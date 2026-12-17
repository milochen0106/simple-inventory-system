// 極簡 HTTP 路由器：比對 method + path pattern，支援 :id 參數。
// 回傳 { handler, params } 或 null。
import { AppError } from '../errors.mjs';

/** 安全解碼路徑參數：畸形 % 跳脫回 400，不可讓 URIError 打掛程序（F-1）。 */
export function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new AppError('請求路徑格式不正確。', 'BAD_REQUEST');
  }
}

export function createRouter() {
  const routes = []; // [{ method, regexp, keys, handler }]

  return {
    /** 註冊路由：method 在 ['GET','POST','PUT','DELETE','*'] 中。
     * opts.roles：允許的角色（D1）。未指定時由 server.mjs 的預設政策決定
     * （GET 限登入者、寫入限 operator 以上）；'public' 表示不需登入。 */
    add(method, pattern, handler, opts = {}) {
      const keys = [];
      let regexp = '^';
      const parts = pattern.split('/').filter((p) => p !== '');
      for (const part of parts) {
        if (part.startsWith(':')) {
          keys.push(part.slice(1));
          regexp += '/([^/]+)';
        } else {
          regexp += `/${part}`;
        }
      }
      regexp += '(?:/)?$';
      routes.push({
        method: method.toUpperCase(),
        regexp: new RegExp(regexp),
        keys,
        handler,
        roles: opts.roles ?? null,
      });
    },

    /** 比對請求，回傳 { handler, params, roles } 或 null。畸形跳脫拋 BAD_REQUEST。 */
    match(method, path) {
      // 分離 query string
      const pathname = String(path ?? '').split('?')[0];
      for (const route of routes) {
        if (route.method !== method && route.method !== '*') continue;
        const m = pathname.match(route.regexp);
        if (!m) continue;
        const params = {};
        for (let i = 0; i < route.keys.length; i++) {
          params[route.keys[i]] = safeDecodeURIComponent(m[i + 1]);
        }
        return { handler: route.handler, params, roles: route.roles };
      }
      return null;
    },
  };
}

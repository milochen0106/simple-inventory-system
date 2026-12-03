// 極簡 HTTP 路由器：比對 method + path pattern，支援 :id 參數。
// 回傳 { handler, params } 或 null。

export function createRouter() {
  const routes = []; // [{ method, regexp, keys, handler }]

  return {
    /** 註冊路由：method 在 ['GET','POST','PUT','DELETE','*'] 中。 */
    add(method, pattern, handler) {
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
      });
    },

    /** 比對請求，回傳 { handler, params } 或 null。 */
    match(method, path) {
      // 分離 query string
      const pathname = path.split('?')[0];
      for (const route of routes) {
        if (route.method !== method && route.method !== '*') continue;
        const m = pathname.match(route.regexp);
        if (!m) continue;
        const params = {};
        for (let i = 0; i < route.keys.length; i++) {
          params[route.keys[i]] = decodeURIComponent(m[i + 1]);
        }
        return { handler: route.handler, params };
      }
      return null;
    },
  };
}

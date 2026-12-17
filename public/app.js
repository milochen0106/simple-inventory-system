// 前端主程式：路由、視圖切換、全域錯誤處理。
import { api } from './lib/api.mjs';
import { el, parseHash, money, mount } from './lib/dom.mjs';
import { setCurrentRole } from './lib/role.mjs';

const VIEWS = {
  dashboard: () => import('./views/dashboard.js'),
  products: () => import('./views/products.js'),
  'inventory-adjustments': () => import('./views/inventory-adjustments.js'),
  purchases: () => import('./views/purchases.js'),
  sales: () => import('./views/sales.js'),
  suppliers: () => import('./views/suppliers.js'),
  customers: () => import('./views/customers.js'),
  returns: () => import('./views/returns.js'),
  statements: () => import('./views/statements.js'),
  reports: () => import('./views/reports.js'),
  settings: () => import('./views/settings.js'),
};

const NAV_ITEMS = [
  { hash: '#/dashboard', label: '總覽', icon: 'dashboard' },
  { hash: '#/products', label: '商品庫存', icon: 'box' },
  { hash: '#/inventory-adjustments', label: '庫存調整', icon: 'adjust' },
  { hash: '#/purchases', label: '進貨紀錄', icon: 'in' },
  { hash: '#/sales', label: '銷貨紀錄', icon: 'out' },
  { hash: '#/suppliers', label: '供應商', icon: 'truck' },
  { hash: '#/customers', label: '客戶', icon: 'users' },
  { hash: '#/returns', label: '退貨折讓', icon: 'adjust' },
  { hash: '#/statements', label: '月結帳單', icon: 'doc' },
  { hash: '#/reports', label: '結帳報表', icon: 'doc' },
  { hash: '#/settings', label: '設定', icon: 'gear' },
];

const ICONS = {
  dashboard: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/></svg>',
  box: '<svg viewBox="0 0 24 24"><path d="M4 7.5 12 3l8 4.5-8 4.5L4 7.5Z"/><path d="M4 7.5V16.5L12 21l8-4.5V7.5"/><path d="M12 12v9"/></svg>',
  in: '<svg viewBox="0 0 24 24"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M4 20h16"/></svg>',
  adjust: '<svg viewBox="0 0 24 24"><path d="M4 7h10M4 17h16M14 4v6M9 14v6"/><circle cx="14" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>',
  out: '<svg viewBox="0 0 24 24"><path d="M12 21V9"/><path d="m7 13 5-5 5 5"/><path d="M4 4h16"/></svg>',
  truck: '<svg viewBox="0 0 24 24"><path d="M3 7h11v8H3z"/><path d="M14 10h4l3 3v2h-7z"/><circle cx="7.5" cy="17.5" r="1.5"/><circle cx="17.5" cy="17.5" r="1.5"/></svg>',
  users: '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3"/><path d="M3 19c0-3 2.7-5 6-5s6 2 6 5"/><path d="M16 11a2.5 2.5 0 1 0 0-5"/><path d="M17 14c1.7 0 4 .9 4 3"/></svg>',
  doc: '<svg viewBox="0 0 24 24"><path d="M6 3h9l3 3v15H6z"/><path d="M15 3v3h3"/><path d="M9 13h6M9 17h6"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1l2.1-1.6-2-3.4-2.5 1a7 7 0 0 0-1.7-1l-.4-2.7h-4l-.4 2.7a7 7 0 0 0-1.7 1l-2.5-1-2 3.4L5.1 11A7 7 0 0 0 5 12c0 .3 0 .7.1 1l-2.1 1.6 2 3.4 2.5-1c.5.4 1.1.8 1.7 1l.4 2.7h4l.4-2.7c.6-.2 1.2-.6 1.7-1l2.5 1 2-3.4L18.9 13c.1-.3.1-.7.1-1Z"/></svg>',
};

let currentParams = { view: 'dashboard', id: null };

function navIcon(name) {
  const span = document.createElement('span');
  span.className = 'nav-icon';
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = ICONS[name] || '';
  return span;
}

function buildNav(user) {
  const items = NAV_ITEMS.map((item) => {
    const link = el('a', {
      href: item.hash,
      onclick: (e) => {
        e.preventDefault();
        location.hash = item.hash;
      },
    }, navIcon(item.icon), el('span', {}, item.label));
    return el('li', {}, link);
  });

  return el('nav', {},
    el('div', { class: 'nav-brand' },
      el('div', { class: 'nav-brand-mark' },
        el('span', { class: 'nav-brand-icon', 'aria-hidden': 'true' }, '庫'),
        el('div', { class: 'nav-brand-text' },
          el('span', { class: 'nav-brand-name' }, '簡易進銷存'),
          el('span', { class: 'nav-brand-sub' }, 'Inventory System'),
        ),
      ),
    ),
    el('div', { class: 'nav-section-label' }, '功能選單'),
    el('ul', { class: 'nav-list' }, ...items),
    el('div', { class: 'nav-footer' },
      el('span', { class: 'nav-footer-meta' }, '零依賴 · 本機資料'),
      el('div', { class: 'nav-footer-row' },
        el('span', { class: 'nav-footer-meta' }, user ? `${user.username}（${{ admin: '管理者', operator: '操作者', reader: '唯讀' }[user.role] || user.role}）` : ''),
        el('button', {
          class: 'theme-toggle', type: 'button', 'aria-label': '登出',
          onclick: async () => {
            try { await api.post('/api/auth/logout', {}); } catch { /* 已登出時忽略 */ }
            location.hash = '#/login';
          },
        }, '登出'),
      ),
      el('div', { class: 'nav-footer-row' },
        el('span', { class: 'nav-footer-ver' }, 'v1.18.1 離線版'),
        el('button', { class: 'theme-toggle', type: 'button', 'aria-label': '切換深色模式', onclick: () => {
          const dark = document.documentElement.dataset.theme !== 'dark';
          document.documentElement.dataset.theme = dark ? 'dark' : 'light';
          localStorage.setItem('inventory-theme', dark ? 'dark' : 'light');
          const toggleBtn = document.querySelector('.theme-toggle');
          if (toggleBtn) toggleBtn.textContent = dark ? '☀️ 淺色模式' : '🌙 深色模式';
        } }, localStorage.getItem('inventory-theme') === 'dark' ? '☀️ 淺色模式' : '🌙 深色模式'),
      ),
    ),
  );
}

function buildMain() {
  return el('main', {},
    el('div', { class: 'page-header' },
      el('div', { class: 'page-header-left' },
        el('h1', { class: 'page-title', id: 'page-title' }, ''),
      ),
      el('div', { class: 'page-header-right', id: 'page-header-right' },
        el('span', { id: 'breadcrumbs', class: 'breadcrumbs' }, ''),
      ),
    ),
    el('div', { id: 'view' }, el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…'))),
  );
}

async function renderApp() {
  document.documentElement.dataset.theme = localStorage.getItem('inventory-theme') === 'dark' ? 'dark' : 'light';
  const app = document.getElementById('app');
  if (!app) return;

  // D1：先查驗證狀態，再決定顯示設定頁、登入頁或主程式。
  let status = null;
  try {
    status = await api.get('/api/auth/status');
  } catch (err) {
    mount(app, el('div', { class: 'empty-state' },
      el('div', { class: 'empty-state-title' }, '無法連線到本機伺服器'),
      el('div', { class: 'empty-state-desc' }, err.message),
    ));
    return;
  }

  const hash = location.hash || '#/dashboard';
  currentParams = parseHash(hash);
  const authMod = await import('./views/auth.js');

  // 尚未建立任何使用者：強制顯示首次設定頁。
  if (status.setup_required) {
    mount(app, el('div', { id: 'auth-view' }));
    await authMod.renderSetup(document.getElementById('auth-view'));
    return;
  }
  // 未登入：顯示登入頁。
  if (!status.authenticated) {
    mount(app, el('div', { id: 'auth-view' }));
    await authMod.renderLogin(document.getElementById('auth-view'));
    return;
  }
  // 臨時密碼登入：強制先變更密碼。
  if (status.user?.password_must_change && currentParams.view !== 'change-password') {
    mount(app, el('div', { id: 'auth-view' }));
    await authMod.renderChangePassword(document.getElementById('auth-view'));
    return;
  }
  if (currentParams.view === 'change-password') {
    mount(app, el('div', { id: 'auth-view' }));
    await authMod.renderChangePassword(document.getElementById('auth-view'));
    return;
  }
  // 已登入卻停在登入／設定頁：回到總覽。
  if (currentParams.view === 'login' || currentParams.view === 'setup') {
    location.hash = '#/dashboard';
    return;
  }

  setCurrentRole(status.user?.role ?? null);
  const navEl = buildNav(status.user);
  const mainEl = buildMain();

  app.replaceChildren(navEl, mainEl);

  const navHash = `#/${currentParams.view}`;

  // 高亮對應的 nav 連結
  const links = navEl.querySelectorAll('a');
  for (const link of links) {
    if (link.getAttribute('href') === navHash) {
      link.classList.add('active');
      link.setAttribute('aria-current', 'page');
    }
  }

  // 更新頁面標題
  const titleEl = document.getElementById('page-title');
  const label = NAV_ITEMS.find((n) => n.hash === navHash)?.label || '總覽';
  if (titleEl) titleEl.textContent = label;
  document.title = `${label}｜簡易進銷存`;

  // 載入視圖
  const viewEl = document.getElementById('view');
  const viewKey = currentParams.view;
  const loader = VIEWS[viewKey];

  if (viewEl) {
    mount(viewEl, el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')));
  }

  if (loader) {
    loader().then((mod) => {
      if (viewEl) {
        mod.render(viewEl, currentParams);
      }
    }).catch((err) => {
      if (viewEl) {
        mount(viewEl,
          el('div', { class: 'empty-state' },
            el('div', { class: 'empty-state-title' }, '載入失敗'),
            el('div', { class: 'empty-state-desc' }, err.message),
          ),
        );
      }
      console.error(err);
    });
  } else {
    if (viewEl) {
      mount(viewEl,
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '找不到頁面'),
          el('div', { class: 'empty-state-desc' }, '請從左側選單選擇功能。'),
        ),
      );
    }
  }
}

/** 對外：mountView(viewModule, params) — 清空 #view 後呼叫 render(params)。 */
export function mountView(viewModule, params) {
  const viewEl = document.getElementById('view');
  if (!viewEl) return;
  viewEl.replaceChildren();
  if (viewModule && typeof viewModule.render === 'function') {
    viewModule.render(viewEl, params);
  }
}

export { money };

// 啟動
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    renderApp();
    window.addEventListener('hashchange', renderApp);
  });
} else {
  renderApp();
  window.addEventListener('hashchange', renderApp);
}

// 全域未捕捉錯誤提示
window.addEventListener('unhandledrejection', (e) => {
  console.error('未處理的 Promise 錯誤：', e.reason);
  const toast = el('div', { class: 'toast error' }, `錯誤：${e.reason?.message || e.reason}`);
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 5000);
});

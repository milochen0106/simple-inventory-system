// 前端主程式：路由、視圖切換、全域錯誤處理。
import { api } from './lib/api.mjs';
import { el, parseHash, money, mount } from './lib/dom.mjs';

const VIEWS = {
  dashboard: () => import('./views/dashboard.js'),
  products: () => import('./views/products.js'),
  purchases: () => import('./views/purchases.js'),
  sales: () => import('./views/sales.js'),
  suppliers: () => import('./views/suppliers.js'),
  customers: () => import('./views/customers.js'),
  statements: () => import('./views/statements.js'),
  settings: () => import('./views/settings.js'),
};

const NAV_ITEMS = [
  { hash: '#/dashboard', label: '總覽' },
  { hash: '#/products', label: '商品庫存' },
  { hash: '#/purchases', label: '進貨紀錄' },
  { hash: '#/sales', label: '銷貨紀錄' },
  { hash: '#/suppliers', label: '供應商' },
  { hash: '#/customers', label: '客戶' },
  { hash: '#/statements', label: '月結帳單' },
  { hash: '#/settings', label: '設定' },
];

let currentView = null;
let currentParams = { view: 'dashboard', id: null };

function buildNav() {
  const items = NAV_ITEMS.map((item) => {
    const active = item.hash === location.hash;
    return el('li', {},
      el('a', {
        href: item.hash,
        class: active ? 'active' : '',
        onclick: (e) => {
          e.preventDefault();
          location.hash = item.hash;
        },
      }, item.label),
    );
  });

  return el('nav', {},
    el('div', { class: 'nav-brand' }, '簡易進銷存'),
    el('ul', { class: 'nav-list' }, ...items),
    el('div', { class: 'nav-footer' }, 'v1.0.0 · 零依賴'),
  );
}

function buildMain() {
  return el('main', {},
    el('div', { class: 'page-header' },
      el('h1', { class: 'page-title', id: 'page-title' }, '總覽'),
      el('div', { class: 'breadcrumbs', id: 'breadcrumbs' }, '')
    ),
    el('div', { id: 'view' }, '載入中…')
  );
}

function renderApp() {
  const app = document.getElementById('app');
  if (!app) return;

  const hash = location.hash || '#/dashboard';
  currentParams = parseHash(hash);

  const navEl = buildNav();
  const mainEl = buildMain();

  app.replaceChildren(navEl, mainEl);

  const navHash = `#/${currentParams.view}`;

  // 高亮對應的 nav 連結
  const links = navEl.querySelectorAll('a');
  for (const link of links) {
    if (link.getAttribute('href') === navHash) {
      link.classList.add('active');
    }
  }

  // 更新頁面標題
  const titleEl = document.getElementById('page-title');
  const label = NAV_ITEMS.find((n) => n.hash === navHash)?.label || '總覽';
  if (titleEl) titleEl.textContent = label;

  // 載入視圖
  const viewEl = document.getElementById('view');
  const viewKey = currentParams.view;
  const loader = VIEWS[viewKey];

  if (viewEl) {
    mount(viewEl, el('div', {}, '載入中…'));
  }

  if (loader) {
    loader().then((mod) => {
      if (viewEl) {
        mod.render(viewEl, currentParams);
      }
    }).catch((err) => {
      if (viewEl) {
        mount(viewEl, el('div', { class: 'empty-state' }, `載入失敗：${err.message}`));
      }
      console.error(err);
    });
  } else {
    if (viewEl) {
      mount(viewEl, el('div', { class: 'empty-state' }, '未知頁面'));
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

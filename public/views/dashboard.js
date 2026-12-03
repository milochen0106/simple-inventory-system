// 總覽頁（spec §8.2）。
import { api } from '../lib/api.mjs';
import { el, money, mount } from '../lib/dom.mjs';

/** 將 dashboard 資料轉成四張卡片（純函式，可測）。 */
export function buildDashboardCards(d) {
  const { period, purchases, sales, gross_profit, margin, receivable } = d;
  const range = `${period.start.slice(5).replace('-', '/')} – ${period.end.slice(5).replace('-', '/')}`;

  return [
    { label: '本期進貨', title: `本期進貨（${range}）`, range, value: money(purchases.net), subtitle: `${purchases.count} 筆進貨`, tone: '' },
    { label: '本期銷貨', title: `本期銷貨（${range}）`, range, value: money(sales.net), subtitle: `${sales.count} 筆銷貨`, tone: 'is-accent' },
    { label: '本期毛利', title: `本期毛利（${range}）`, range, value: money(gross_profit), subtitle: `毛利率 ${margin}%`, tone: gross_profit < 0 ? 'is-danger' : '' },
    { label: '待收款', title: `待收款（${range}）`, range, value: money(receivable), subtitle: '本期未收款金額', tone: Number(receivable) > 0 ? 'is-warn' : '' },
  ];
}

/** 總覽視圖：四張卡 + 最近進貨/銷貨 + 低庫存清單。 */
export async function renderDashboard(element, params) {
  const cardsWrap = el('div', { class: 'stat-grid' });

  const recentWrap = el('section', { class: 'section' });
  const lowStockWrap = el('section', { class: 'section' });

  element.replaceChildren(cardsWrap, recentWrap, lowStockWrap);

  let dashboard = null;
  let recentPurchases = [];
  let recentSales = [];
  let lowStockProducts = [];

  async function load() {
    try {
      const _now = new Date();
      const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;
      const [dash, purchases, sales, lowProducts] = await Promise.all([
        api.get(`/api/dashboard?today=${today}`),
        api.get('/api/purchases'),
        api.get('/api/sales'),
        api.get('/api/products?low=true'),
      ]);
      dashboard = dash;
      recentPurchases = (purchases || []).slice(0, 5);
      recentSales = (sales || []).slice(0, 5);
      lowStockProducts = lowProducts || [];

      renderCards();
      renderRecent();
      renderLowStock();
    } catch (err) {
      element.replaceChildren(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '載入失敗'),
          el('div', { class: 'empty-state-desc' }, err.message),
        )
      );
    }
  }

  function renderCards() {
    const cards = buildDashboardCards(dashboard);
    cardsWrap.replaceChildren(...cards.map((card) =>
      el('div', { class: `stat-card ${card.tone}`.trim() },
        el('div', { class: 'stat-label' },
          el('span', {}, card.label || card.title),
          el('span', { class: 'stat-label-range' }, card.range),
        ),
        el('div', { class: 'stat-value' }, card.value),
        el('div', { class: 'stat-meta' }, card.subtitle),
      )
    ));
  }

  function renderRecent() {
    const header = el('div', { class: 'section-header' },
      el('h2', { class: 'section-title' }, '最近交易'),
    );

    if (recentPurchases.length === 0 && recentSales.length === 0) {
      recentWrap.replaceChildren(
        header,
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '尚無交易紀錄'),
          el('div', { class: 'empty-state-desc' }, '新增進貨或銷貨後，最近紀錄會顯示在這裡。'),
        ),
      );
      return;
    }

    const combined = [
      ...recentPurchases.map((p) => ({
        kind: '進貨',
        kindClass: 'badge badge-muted',
        date: p.date,
        doc_no: p.doc_no,
        party: p.supplier_name,
        amount: money(p.total_cost_twd),
        hash: `#/purchases/${p.id}`,
      })),
      ...recentSales.map((s) => ({
        kind: '銷貨',
        kindClass: 'badge badge-ok',
        date: s.date,
        doc_no: s.doc_no,
        party: s.customer_name,
        amount: money(s.total_twd),
        hash: `#/sales/${s.id}`,
      })),
    ].sort((a, b) => b.date.localeCompare(a.date) || b.doc_no.localeCompare(a.doc_no)).slice(0, 8);

    recentWrap.replaceChildren(
      header,
      el('div', { class: 'table-wrap' },
        el('table', {},
          el('thead', {},
            el('tr', {},
              el('th', {}, '類型'),
              el('th', {}, '日期'),
              el('th', {}, '單號'),
              el('th', {}, '對象'),
              el('th', { class: 'numeric' }, '金額（TWD）'),
            )
          ),
          el('tbody', {},
            ...combined.map((row) => el('tr', {
              style: { cursor: 'pointer' },
              onclick: () => { location.hash = row.hash; },
            },
              el('td', {}, el('span', { class: row.kindClass }, row.kind)),
              el('td', {}, row.date),
              el('td', { class: 'mono', style: { fontSize: '13px' } }, row.doc_no),
              el('td', {}, row.party ?? '—'),
              el('td', { class: 'numeric' }, row.amount),
            ))
          )
        )
      )
    );
  }

  function renderLowStock() {
    const header = el('div', { class: 'section-header' },
      el('h2', { class: 'section-title' }, '庫存提醒'),
    );

    if (lowStockProducts.length === 0) {
      lowStockWrap.replaceChildren(
        header,
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '庫存狀態正常'),
          el('div', { class: 'empty-state-desc' }, '目前沒有低於安全庫存的商品。'),
        ),
      );
      return;
    }

    lowStockWrap.replaceChildren(
      el('div', { class: 'section-header' },
        el('h2', { class: 'section-title' }, '庫存提醒'),
        el('span', { class: 'badge badge-danger' }, `${lowStockProducts.length} 項低於安全庫存`),
      ),
      el('div', { class: 'table-wrap' },
        el('table', {},
          el('thead', {},
            el('tr', {},
              el('th', {}, '品名'),
              el('th', {}, '規格'),
              el('th', {}, '材質'),
              el('th', { class: 'numeric' }, '目前庫存'),
              el('th', { class: 'numeric' }, '安全庫存'),
            )
          ),
          el('tbody', {},
            ...lowStockProducts.map((p) => el('tr', {
              class: 'row-low',
              style: { cursor: 'pointer' },
              onclick: () => { location.hash = `#/products/${p.id}`; },
            },
              el('td', { style: { fontWeight: '600' } }, p.name),
              el('td', {}, p.spec ?? ''),
              el('td', {}, p.material ?? ''),
              el('td', { class: 'numeric', style: { color: 'var(--danger)', fontWeight: '700' } }, String(p.stock_qty ?? 0)),
              el('td', { class: 'numeric' }, String(p.safety_stock ?? 0)),
            ))
          )
        )
      )
    );
  }

  await load();
}

export async function render(element, params) {
  return renderDashboard(element, params);
}

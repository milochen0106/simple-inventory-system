// 總覽頁（spec §8.2）。
import { api } from '../lib/api.mjs';
import { el, money, mount } from '../lib/dom.mjs';

/** 將 dashboard 資料轉成四張卡片（純函式，可測）。 */
export function buildDashboardCards(d) {
  const { period, purchases, sales, gross_profit, margin, receivable } = d;
  const range = `${period.start.slice(5).replace('-', '/')} ~ ${period.end.slice(5).replace('-', '/')}`;

  return [
    { title: `本期進貨（${range}）`, value: money(purchases.net), subtitle: `${purchases.count} 筆進貨` },
    { title: `本期銷貨（${range}）`, value: money(sales.net), subtitle: `${sales.count} 筆銷貨` },
    { title: `本期毛利（${range}）`, value: money(gross_profit), subtitle: `毛利率 ${margin}%` },
    { title: `待收款（${range}）`, value: money(receivable), subtitle: '本期未收款金額' },
  ];
}

/** 總覽視圖：四張卡 + 最近進貨/銷貨 + 低庫存清單。 */
export async function renderDashboard(element, params) {
  const cardsWrap = el('div', {
    style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px', marginBottom: '24px' },
  });

  const recentWrap = el('div', { style: { marginBottom: '24px' } });
  const lowStockWrap = el('div', {});

  element.replaceChildren(
    el('h2', {}, '總覽'),
    cardsWrap,
    recentWrap,
    lowStockWrap,
  );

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
        el('h2', {}, '總覽'),
        el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入失敗：${err.message}`)
      );
    }
  }

  function renderCards() {
    const cards = buildDashboardCards(dashboard);
    cardsWrap.replaceChildren(...cards.map((card) =>
      el('div', {
        style: { background: '#ffffff', padding: '16px', border: '1px solid #d8d4c8', borderRadius: '8px' },
      },
        el('div', { style: { fontSize: '13px', color: '#6b6b6b', marginBottom: '6px' } }, card.title),
        el('div', { style: { fontSize: '20px', fontWeight: '700', fontFamily: 'monospace' } }, card.value),
        el('div', { style: { fontSize: '13px', color: '#6b6b6b', marginTop: '6px' } }, card.subtitle),
      )
    ));
  }

  function renderRecent() {
    if (recentPurchases.length === 0 && recentSales.length === 0) {
      recentWrap.replaceChildren(
        el('h3', { style: { marginTop: '0', fontSize: '16px' } }, '最近進貨 / 銷貨'),
        el('div', { class: 'empty-state' }, '尚無進貨或銷貨紀錄。'),
      );
      return;
    }

    const combined = [
      ...recentPurchases.map((p) => ({
        kind: '進貨',
        date: p.date,
        doc_no: p.doc_no,
        party: p.supplier_name,
        amount: money(p.total_cost_twd),
        hash: `#/purchases/${p.id}`,
      })),
      ...recentSales.map((s) => ({
        kind: '銷貨',
        date: s.date,
        doc_no: s.doc_no,
        party: s.customer_name,
        amount: money(s.total_twd),
        hash: `#/sales/${s.id}`,
      })),
    ].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 8);

    recentWrap.replaceChildren(
      el('h3', { style: { marginTop: '0', fontSize: '16px' } }, '最近進貨 / 銷貨'),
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
            el('td', {}, row.kind),
            el('td', {}, row.date),
            el('td', {}, row.doc_no),
            el('td', {}, row.party ?? '—'),
            el('td', { class: 'numeric' }, row.amount),
          ))
        )
      )
    );
  }

  function renderLowStock() {
    if (lowStockProducts.length === 0) {
      lowStockWrap.replaceChildren(
        el('h3', { style: { marginTop: '0', fontSize: '16px' } }, '低於安全庫存'),
        el('div', { class: 'empty-state' }, '目前無低於安全庫存的商品。'),
      );
      return;
    }

    lowStockWrap.replaceChildren(
      el('h3', { style: { marginTop: '0', fontSize: '16px', color: '#b3261e' } }, `低於安全庫存（${lowStockProducts.length} 項）`),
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
            style: { background: '#fdecec', cursor: 'pointer' },
            onclick: () => { location.hash = `#/products/${p.id}`; },
          },
            el('td', {}, p.name),
            el('td', {}, p.spec ?? ''),
            el('td', {}, p.material ?? ''),
            el('td', { class: 'numeric', style: { color: '#b3261e', fontWeight: '600' } }, String(p.stock_qty ?? 0)),
            el('td', { class: 'numeric' }, String(p.safety_stock ?? 0)),
          ))
        )
      )
    );
  }

  await load();
}

export async function render(element, params) {
  return renderDashboard(element, params);
}

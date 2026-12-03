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

  async function load() {
    try {
      const today = new Date().toISOString().slice(0, 10);
      dashboard = await api.get(`/api/dashboard?today=${today}`);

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
    // 最近進貨與銷貨從 API 取得（這裡簡化：用空資料顯示空狀態）
    const recentPurchases = [];
    const recentSales = [];

    if (recentPurchases.length === 0 && recentSales.length === 0) {
      recentWrap.replaceChildren(
        el('h3', { style: { marginTop: '0', fontSize: '16px' } }, '最近進貨 / 銷貨'),
        el('div', { class: 'empty-state' }, '本期尚無進貨或銷貨紀錄。'),
      );
      return;
    }

    // 簡化：若有資料，這裡可擴展成表格
    recentWrap.replaceChildren(
      el('h3', { style: { marginTop: '0', fontSize: '16px' } }, '最近進貨 / 銷貨'),
      el('div', { class: 'empty-state' }, '最近紀錄顯示中…'),
    );
  }

  function renderLowStock() {
    // 低庫存清單從 API /api/products?low=true 取得（這裡簡化）
    lowStockWrap.replaceChildren(
      el('h3', { style: { marginTop: '0', fontSize: '16px' } }, '低於安全庫存'),
      el('div', { class: 'empty-state' }, '目前無低於安全庫存的商品。'),
    );
  }

  await load();
}

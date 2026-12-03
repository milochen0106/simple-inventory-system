// 佔位視圖：總覽
import { api } from '../lib/api.mjs';
import { el, money } from '../lib/dom.mjs';

export async function render(element, params) {
  element.replaceChildren(
    el('h2', {}, '總覽'),
    el('p', {}, '帳務期間與業務摘要（資料來自 API）'),
    el('div', { id: 'dashboard-summary', style: { marginTop: '16px' } }, '載入中…'),
  );

  try {
    const data = await api.get('/api/dashboard');
    const summary = document.getElementById('dashboard-summary');
    if (summary) {
      summary.replaceChildren(
        el('table', {},
          el('thead', {},
            el('tr', {},
              el('th', {}, '項目'),
              el('th', { class: 'numeric' }, '金額'),
              el('th', { class: 'numeric' }, '筆數')
            )
          ),
          el('tbody', {},
            el('tr', {},
              el('td', {}, '進貨未稅'),
              el('td', { class: 'numeric' }, money(data.purchases.net)),
              el('td', { class: 'numeric' }, data.purchases.count)
            ),
            el('tr', {},
              el('td', {}, '銷貨未稅'),
              el('td', { class: 'numeric' }, money(data.sales.net)),
              el('td', { class: 'numeric' }, data.sales.count)
            ),
            el('tr', {},
              el('td', {}, '毛利'),
              el('td', { class: 'numeric' }, money(data.gross_profit)),
              el('td', { class: 'numeric' }, '—')
            ),
            el('tr', {},
              el('td', {}, '毛利率'),
              el('td', { class: 'numeric' }, data.margin + '%'),
              el('td', { class: 'numeric' }, '—')
            ),
            el('tr', {},
              el('td', {}, '應收餘額'),
              el('td', { class: 'numeric' }, money(data.receivable)),
              el('td', { class: 'numeric' }, '—')
            )
          )
        )
      );
    }
  } catch (err) {
    element.replaceChildren(
      el('h2', {}, '總覽'),
      el('p', { class: 'field-error', style: { color: '#b3261e' } }, `載入失敗：${err.message}`)
    );
  }
}

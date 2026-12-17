// D10：付款狀態徽章與付款紀錄區（進貨／銷貨共用）。
import { api } from '../lib/api.mjs';
import { el, twdMoney } from '../lib/dom.mjs';
import { parseAmountOrThrow } from '../../shared/domain.mjs';
import { canWrite } from '../lib/role.mjs';

export function paymentBadge(row, kind) {
  const total = Number(row.total_twd ?? 0);
  const paidAmount = Number(row.paid_amount_twd ?? (row.paid ? total : 0));
  const label = kind === 'purchase' ? ['未付款', '部分付款', '已付款'] : ['未收款', '部分收款', '已收款'];
  if (paidAmount >= total && total > 0) return el('span', { class: 'badge badge-ok' }, label[2]);
  if (paidAmount > 0) return el('span', { class: 'badge badge-warn' }, `${label[1]}（餘 ${twdMoney(total - paidAmount)}）`);
  return el('span', { class: 'badge badge-warn' }, label[0]);
}

export function taxRateSelect(value) {
  const select = el('select', { style: { width: '110px' }, 'aria-label': '稅率' },
    el('option', { value: '0.05' }, '5%'),
    el('option', { value: '0' }, '0%（零稅率／免稅）'));
  select.value = Number(value) === 0 ? '0' : '0.05';
  return select;
}

/**
 * 付款紀錄區：顯示已付／餘額、紀錄列表與新增付款表單。
 * docType: 'purchase'|'sale'，docId 既有單據 id，getHeader() 回傳目前單頭。
 */
export function paymentSection({ docType, docId, kind }) {
  const wrap = el('div', { class: 'form-section' },
    el('h3', { class: 'form-section-title' }, kind === 'purchase' ? '付款紀錄' : '收款紀錄'));
  const body = el('div', {}, '載入中…');
  wrap.append(body);
  const endpoint = docType === 'purchase' ? 'purchases' : 'sales';

  async function load() {
    try {
      const [doc, payments] = await Promise.all([
        api.get(`/api/${endpoint}/${docId}`),
        api.get(`/api/${endpoint}/${docId}/payments`),
      ]);
      const header = doc.header ?? doc;
      const total = Number(header.total_twd ?? 0);
      const paidAmount = Number(header.paid_amount_twd ?? 0);
      const balance = total - paidAmount;
      const today = new Date();
      const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      const amountInput = el('input', { type: 'text', placeholder: '金額 (TWD)', style: { width: '140px' } });
      const dateInput = el('input', { type: 'date', value: todayStr, style: { width: '160px' } });
      const methodInput = el('input', { type: 'text', placeholder: '方式（匯款／現金…）', style: { width: '160px' } });
      const msg = el('div', { class: 'field-error', style: { display: 'none' } });
      const addBtn = el('button', {
        type: 'button', class: 'btn btn-primary btn-sm', disabled: balance <= 0,
        onclick: async () => {
          msg.style.display = 'none';
          try {
            await api.post(`/api/${endpoint}/${docId}/payments`, {
              amount_twd: parseAmountOrThrow(amountInput.value, '付款金額'),
              paid_date: dateInput.value,
              method: methodInput.value.trim() || null,
            });
            await load();
          } catch (err) {
            msg.textContent = err.message || '新增付款失敗';
            msg.style.display = 'block';
          }
        },
      }, kind === 'purchase' ? '新增付款' : '新增收款');
      body.replaceChildren(
        el('div', { style: { marginBottom: '12px', fontSize: '14px' } },
          `含稅總額 ${twdMoney(total)}　已${kind === 'purchase' ? '付' : '收'} ${twdMoney(paidAmount)}　未付餘額 ${twdMoney(balance)}`),
        payments.length
          ? el('div', { class: 'table-wrap' }, el('table', { class: 'table' },
            el('thead', {}, el('tr', {}, el('th', {}, '日期'), el('th', {}, '金額'), el('th', {}, '方式'), el('th', {}, '備註'))),
            el('tbody', {}, ...payments.map((p) => el('tr', {},
              el('td', {}, p.paid_date),
              el('td', {}, twdMoney(p.amount_twd)),
              el('td', {}, p.method || '—'),
              el('td', {}, p.note || '—'))))))
          : el('div', { style: { color: 'var(--muted)', fontSize: '13px', marginBottom: '12px' } }, '尚無付款紀錄'),
        ...(canWrite() ? [el('div', { class: 'form-row', style: { marginTop: '12px' } }, amountInput, dateInput, methodInput, addBtn)] : []),
        msg,
      );
    } catch (err) {
      body.replaceChildren(el('div', { class: 'field-error' }, err.message || '載入付款紀錄失敗'));
    }
  }
  load();
  return wrap;
}

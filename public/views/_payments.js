// D10：付款狀態徽章與付款紀錄區（進貨／銷貨共用）。
import { api } from '../lib/api.mjs';
import { el, twdMoney } from '../lib/dom.mjs';
import { parseAmountOrThrow } from '../../shared/domain.mjs';
import { canWrite, isAdmin } from '../lib/role.mjs';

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
      const methodSelect = el('select', { style: { width: '130px' }, 'aria-label': '收付款方式' },
        el('option', { value: '' }, '方式（未填）'),
        el('option', { value: 'transfer' }, '匯款'),
        el('option', { value: 'cash' }, '現金'),
        el('option', { value: 'check' }, '支票'),
        el('option', { value: 'other' }, '其他'));
      const checkNoInput = el('input', { type: 'text', placeholder: '票號（支票必填）', style: { width: '150px', display: 'none' } });
      const checkDueInput = el('input', { type: 'date', 'aria-label': '支票到期日', style: { width: '160px', display: 'none' } });
      methodSelect.addEventListener('change', () => {
        const isCheck = methodSelect.value === 'check';
        checkNoInput.style.display = isCheck ? '' : 'none';
        checkDueInput.style.display = isCheck ? '' : 'none';
      });
      const msg = el('div', { class: 'field-error', style: { display: 'none' } });
      // 冪等鍵：表單開啟時產生，失敗重試沿用，防連點/重送重複入帳。
      const idempotencyKey = crypto.randomUUID();
      const addBtn = el('button', {
        type: 'button', class: 'btn btn-primary btn-sm', disabled: balance <= 0,
        onclick: async () => {
          msg.style.display = 'none';
          try {
            if (methodSelect.value === 'check'
              && (!checkNoInput.value.trim() || !checkDueInput.value)) {
              throw new Error('付款方式為支票時，票號與支票到期日必填。');
            }
            if (methodSelect.value === 'check' && checkDueInput.value < dateInput.value) {
              throw new Error('支票到期日不得早於收票日（付款日期）。');
            }
            addBtn.disabled = true;
            await api.post(`/api/${endpoint}/${docId}/payments`, {
              amount_twd: parseAmountOrThrow(amountInput.value, '付款金額'),
              paid_date: dateInput.value,
              method: methodSelect.value || null,
              check_no: methodSelect.value === 'check' ? checkNoInput.value.trim() : null,
              check_due_date: methodSelect.value === 'check' ? checkDueInput.value : null,
            }, { 'Idempotency-Key': idempotencyKey });
            await load();
          } catch (err) {
            addBtn.disabled = false;
            msg.textContent = err.message || '新增付款失敗';
            msg.style.display = 'block';
          }
        },
      }, kind === 'purchase' ? '新增付款' : '新增收款');
      body.replaceChildren(
        el('div', { style: { marginBottom: '12px', fontSize: '14px' } },
          `含稅總額 ${twdMoney(total)}　已${kind === 'purchase' ? '付' : '收'} ${twdMoney(paidAmount)}`
          + `　${kind === 'purchase' ? '應付' : '應收'}帳款餘額 ${twdMoney(balance)}`
          + (() => {
            const notes = payments
              .filter((x) => x.method === 'check' && !x.check_cleared && !x.check_bounced)
              .reduce((sum, x) => sum + Number(x.amount_twd ?? 0), 0);
            return notes > 0
              ? `　${kind === 'purchase' ? '應付' : '應收'}票據（未兌現）${twdMoney(notes)}　總曝險 ${twdMoney(balance + notes)}`
              : '';
          })()),
        payments.length
          ? el('div', { class: 'table-wrap' }, el('table', { class: 'table' },
            el('thead', {}, el('tr', {}, el('th', {}, '日期'), el('th', {}, '金額'), el('th', {}, '方式'), el('th', {}, '票號／到期日'), el('th', {}, '備註'), el('th', {}, ''))),
            el('tbody', {}, ...payments.map((p) => el('tr', {},
              el('td', {}, p.paid_date),
              el('td', {}, twdMoney(p.amount_twd)),
              el('td', {}, p.method_label || p.method || '—'),
              el('td', {}, p.method === 'check'
                ? `${p.check_no || '—'}／${p.check_due_date || '—'}（${{
                  cleared: '已兌現', uncleared: '未兌現',
                  overdue_uncleared: '逾期未兌現', bounced: '已跳票，付款失效',
                }[p.check_status] ?? (p.check_cleared ? '已兌現' : '未兌現')}）`
                : '—'),
              el('td', {}, p.note || '—'),
              el('td', {}, ...(canWrite() && p.method === 'check' && !p.check_bounced ? [el('button', {
                type: 'button', class: 'btn btn-ghost btn-sm',
                onclick: async () => {
                  try {
                    await api.post(`/api/payments/${p.id}/check-cleared`, { cleared: p.check_cleared ? 0 : 1 });
                    await load();
                  } catch (err) {
                    msg.textContent = err.message || '標記兌現失敗';
                    msg.style.display = 'block';
                  }
                },
              }, p.check_cleared ? '取消兌現' : '標記兌現')] : []),
              ...(isAdmin() && p.method === 'check' ? [el('button', {
                type: 'button', class: 'btn btn-ghost btn-sm',
                onclick: async () => {
                  const note = p.check_bounced ? null : window.prompt('跳票/退票原因（可留空）：', '');
                  if (!p.check_bounced && note === null) return;
                  try {
                    await api.post(`/api/payments/${p.id}/check-bounced`, {
                      bounced: !p.check_bounced, note: note || null,
                    });
                    await load();
                  } catch (err) {
                    msg.textContent = err.message || '標記跳票失敗';
                    msg.style.display = 'block';
                  }
                },
              }, p.check_bounced ? '取消跳票' : '標記跳票')] : [])))))))
          : el('div', { style: { color: 'var(--muted)', fontSize: '13px', marginBottom: '12px' } }, '尚無付款紀錄'),
        ...(canWrite() ? [el('div', { class: 'form-row', style: { marginTop: '12px' } }, amountInput, dateInput, methodSelect, checkNoInput, checkDueInput, addBtn)] : []),
        msg,
      );
    } catch (err) {
      body.replaceChildren(el('div', { class: 'field-error' }, err.message || '載入付款紀錄失敗'));
    }
  }
  load();
  return wrap;
}

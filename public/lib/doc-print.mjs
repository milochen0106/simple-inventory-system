// 出貨單/進貨單 A4 列印（Sprint 11 F5）：預覽覆蓋層＋列印版式。
// 資料來自 /api/sales/:id/print、/api/purchases/:id/print（白名單組裝、不含成本）。
// 列印時 print.css 只輸出 .print-sheet（公司抬頭、對象、明細、稅額合計、簽收欄）。
import { api } from './api.mjs';
import { el, twdMoney } from './dom.mjs';

function qtyText(qty) {
  return String(Number(qty));
}

function buildSheet(doc) {
  const company = doc.company ?? {};
  const party = doc.party ?? {};
  const companyMeta = [
    company.tax_id && `統編 ${company.tax_id}`,
    company.phone && `電話 ${company.phone}`,
    company.address,
  ].filter(Boolean).join('　');
  const partyMeta = [
    party.tax_id && `統編 ${party.tax_id}`,
    party.phone && `電話 ${party.phone}`,
    party.address,
  ].filter(Boolean).join('　');

  const rows = [];
  (doc.items ?? []).forEach((item, index) => {
    const nameText = [item.name, item.spec].filter(Boolean).join(' ');
    rows.push(el('tr', {},
      el('td', { class: 'print-num' }, String(index + 1)),
      el('td', {}, item.sku ? `${nameText}（${item.sku}）` : nameText,
        item.note ? el('div', { class: 'print-item-note' }, item.note) : null),
      el('td', { class: 'print-num' }, qtyText(item.qty)),
      el('td', {}, item.unit),
      el('td', { class: 'print-num' }, twdMoney(item.unit_price_twd)),
      el('td', { class: 'print-num' }, twdMoney(item.amount_twd))));
    for (const c of item.components ?? []) {
      const cName = [c.name, c.spec].filter(Boolean).join(' ');
      rows.push(el('tr', { class: 'print-component-row' },
        el('td', {}, ''),
        el('td', { class: 'print-component' },
          `└ ${c.sku ? `${cName}（${c.sku}）` : cName}　每組 ${qtyText(c.qty_per_set)} ${c.unit}`),
        el('td', { class: 'print-num' }, qtyText(c.total_qty)),
        el('td', {}, c.unit),
        el('td', {}, ''),
        el('td', {}, '')));
    }
  });

  return el('div', { class: 'print-sheet' },
    el('div', { class: 'print-company' }, company.name || '（未設定公司名稱）'),
    companyMeta ? el('div', { class: 'print-company-meta' }, companyMeta) : null,
    el('h2', { class: 'print-title' }, doc.title),
    el('div', { class: 'print-head-grid' },
      el('div', {},
        el('div', {}, `${doc.party_label}：${party.name || '—'}`),
        partyMeta ? el('div', { class: 'print-party-meta' }, partyMeta) : null),
      el('div', { class: 'print-head-right' },
        el('div', {}, `單號：${doc.doc_no}`),
        el('div', {}, `日期：${doc.date}`),
        doc.due_date ? el('div', {}, `到期日：${doc.due_date}`) : null,
        doc.invoice_no ? el('div', {}, `發票號碼：${doc.invoice_no}`) : null)),
    el('table', { class: 'print-table' },
      el('thead', {}, el('tr', {},
        el('th', {}, '項次'), el('th', {}, '品名規格'),
        el('th', { class: 'print-num' }, '數量'), el('th', {}, '單位'),
        el('th', { class: 'print-num' }, '未稅單價'), el('th', { class: 'print-num' }, '未稅小計'))),
      el('tbody', {}, ...rows),
      el('tfoot', {},
        el('tr', {}, el('td', { colspan: '5', class: 'print-num' }, '未稅合計'),
          el('td', { class: 'print-num' }, twdMoney(doc.subtotal_twd))),
        el('tr', {}, el('td', { colspan: '5', class: 'print-num' },
          `稅額（${Math.round(Number(doc.tax_rate) * 100)}%）`),
          el('td', { class: 'print-num' }, twdMoney(doc.tax_twd))),
        el('tr', { class: 'print-grand-total' },
          el('td', { colspan: '5', class: 'print-num' }, '含稅合計'),
          el('td', { class: 'print-num' }, twdMoney(doc.total_twd))),
        ...(doc.kind === 'purchase' ? [
          el('tr', {}, el('td', { colspan: '5', class: 'print-num' }, '關稅'),
            el('td', { class: 'print-num' }, twdMoney(doc.customs_duty_twd ?? 0))),
          el('tr', {}, el('td', { colspan: '5', class: 'print-num' }, '運費'),
            el('td', { class: 'print-num' }, twdMoney(doc.freight_twd ?? 0))),
          el('tr', {}, el('td', { colspan: '5', class: 'print-num' }, '入庫總成本（含關稅/運費）'),
            el('td', { class: 'print-num' }, twdMoney(doc.total_cost_twd ?? doc.total_twd))),
        ] : []),
        el('tr', {}, el('td', { colspan: '5', class: 'print-num' },
          doc.kind === 'purchase' ? '已付金額' : '已收金額'),
          el('td', { class: 'print-num' }, twdMoney(doc.paid_amount_twd ?? 0))),
        el('tr', {}, el('td', { colspan: '5', class: 'print-num' }, '餘額'),
          el('td', { class: 'print-num' }, twdMoney(doc.balance_twd ?? doc.total_twd))))),
    doc.note ? el('div', { class: 'print-note' }, `備註：${doc.note}`) : null,
    el('div', { class: 'print-signatures' },
      el('div', { class: 'print-signature' }, `${doc.signature_label}：`),
      el('div', { class: 'print-signature' }, '日期：')));
}

/**
 * 開啟列印預覽。kind: 'sale'（出貨單）|'purchase'（進貨單）。
 * 銷貨單可切換「展開 set 組成」；列印按鈕呼叫 window.print()，print.css 只印單據。
 */
export async function openDocPrint(kind, docId) {
  const endpoint = kind === 'sale' ? 'sales' : 'purchases';
  const sheetWrap = el('div', { class: 'print-preview-body' }, '載入中…');
  const expandCheckbox = el('input', { type: 'checkbox', 'aria-label': '展開 set 組成' });
  const overlay = el('div', { class: 'print-overlay' },
    el('div', { class: 'print-overlay-bar no-print' },
      el('strong', {}, kind === 'sale' ? '出貨單列印預覽' : '進貨單列印預覽'),
      ...(kind === 'sale' ? [el('label', { class: 'print-expand-toggle' },
        expandCheckbox, ' 展開 set 組成')] : []),
      el('span', { style: { flex: '1' } }),
      el('button', {
        type: 'button', class: 'btn btn-primary btn-sm',
        onclick: () => window.print(),
      }, '列印'),
      el('button', {
        type: 'button', class: 'btn btn-ghost btn-sm',
        onclick: () => overlay.remove(),
      }, '關閉')),
    sheetWrap);
  document.body.appendChild(overlay);

  async function load() {
    try {
      const query = kind === 'sale' && expandCheckbox.checked ? '?expand=1' : '';
      const doc = await api.get(`/api/${endpoint}/${docId}/print${query}`);
      const warnings = (doc.warnings ?? []).map((w) => el('div',
        { class: 'field-error no-print', style: { marginBottom: '8px' } }, `提醒：${w}`));
      sheetWrap.replaceChildren(...warnings, buildSheet(doc));
    } catch (err) {
      sheetWrap.replaceChildren(
        el('div', { class: 'field-error' }, `載入列印資料失敗：${err.message}`));
    }
  }
  expandCheckbox.addEventListener('change', load);
  await load();
  return overlay;
}

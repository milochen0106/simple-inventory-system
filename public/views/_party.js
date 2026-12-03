// 供應商／客戶共用：供應商／客戶詳情的骨架與純函式。
import { api } from '../lib/api.mjs';
import { el, money, mount } from '../lib/dom.mjs';

/** 將 getParty 回傳的總額轉成顯示用文字（純函式，可測）。 */
export function buildPartySummary(party) {
  const totalCents = Number(party.total_cents ?? 0);
  const unpaidCents = Number(party.unpaid_cents ?? 0);

  return {
    totalText: money(totalCents),
    unpaidText: money(unpaidCents),
    isOverdue: unpaidCents > 0,
  };
}

/** 建立供應商／客戶列表列資料。 */
export function buildPartyRows(parties) {
  return parties.map((p) => ({
    id: p.id,
    name: p.name,
    contact: p.contact ?? '',
    phone: p.phone ?? '',
    tax_id: p.tax_id ?? '',
    payment_type: p.payment_type ?? '',
    is_active: p.is_active ?? 1,
    total_cents: Number(p.total_cents ?? 0),
    unpaid_cents: Number(p.unpaid_cents ?? 0),
    doc_count: Number(p.doc_count ?? 0),
    summary: buildPartySummary(p),
  }));
}

/** 渲染供應商／客戶列表與詳情頁面（kind = 'supplier' 或 'customer'）。 */
export async function renderParties(kind, element, params) {
  const partyLabel = kind === 'supplier' ? '供應商' : '客戶';
  const searchInput = el('input', {
    placeholder: `搜尋${partyLabel}名稱／聯絡人／電話／統編`,
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '280px' },
  });

  const activeOnly = el('input', { type: 'checkbox', checked: true });
  const activeLabel = el('label', { style: { marginLeft: '6px', fontSize: '14px' } }, '只顯示啟用');

  const toolbar = el('div', {
    style: { display: 'flex', gap: '12px', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap' },
  },
    el('span', { style: { fontSize: '14px', color: '#6b6b6b' } }, '搜尋：'),
    searchInput,
    activeOnly,
    activeLabel,
    el('button', {
      class: 'btn btn-primary',
      onclick: () => { location.hash = `#/${kind}/new`; },
    }, `+ 新增${partyLabel}`),
  );

  const tableWrap = el('div', { id: `${kind}-table-wrap` });

  element.replaceChildren(
    el('h2', {}, `${partyLabel}主檔`),
    toolbar,
    tableWrap,
  );

  let parties = [];

  async function load() {
    try {
      parties = await api.get(`/api/${kind}s`);
      renderTable();
    } catch (err) {
      tableWrap.replaceChildren(
        el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入失敗：${err.message}`)
      );
    }
  }

  function renderTable() {
    const q = searchInput.value.toLowerCase();
    const showActive = activeOnly.checked;

    let filtered = parties.filter((p) => {
      if (showActive && !p.is_active) return false;
      if (!q) return true;
      return String(p.name ?? '').toLowerCase().includes(q)
        || String(p.contact ?? '').toLowerCase().includes(q)
        || String(p.phone ?? '').toLowerCase().includes(q)
        || String(p.tax_id ?? '').toLowerCase().includes(q);
    });

    const rows = buildPartyRows(filtered);

    const headerCols = [
      el('th', {}, '名稱'),
      el('th', {}, '聯絡人'),
      el('th', {}, '電話'),
      el('th', {}, '統編'),
      kind === 'supplier' ? el('th', {}, '結帳方式') : el('th', {}, '狀態'),
      el('th', { class: 'numeric' }, '單據數'),
      el('th', { class: 'numeric' }, '累計金額'),
      el('th', { class: 'numeric' }, '未付款'),
      el('th', {}, '操作'),
    ];

    const header = el('thead', {}, el('tr', {}, ...headerCols));

    const bodyRows = rows.map((row) => {
      const summary = row.summary;
      const statusBadge = row.is_active
        ? el('span', { style: { color: '#1f6f5c', fontWeight: '600' } }, '啟用')
        : el('span', { style: { color: '#b3261e', fontWeight: '600' } }, '停用');

      const overdueBadge = summary.isOverdue
        ? el('span', { style: { color: '#b3261e', fontWeight: '600', marginLeft: '6px' } }, '逾款')
        : '';

      return el('tr', {},
        el('td', {}, row.name),
        el('td', {}, row.contact),
        el('td', {}, row.phone),
        el('td', {}, row.tax_id),
        kind === 'supplier'
          ? el('td', {}, row.payment_type === 'prepaid' ? '現付' : '月結')
          : el('td', {}, statusBadge),
        el('td', { class: 'numeric' }, row.doc_count.toString()),
        el('td', { class: 'numeric' }, summary.totalText),
        el('td', { class: 'numeric', style: { color: summary.isOverdue ? '#b3261e' : '#6b6b6b' } },
          summary.unpaidText, ' ', overdueBadge),
        el('td', {},
          el('button', { class: 'btn btn-ghost', onclick: () => { location.hash = `#/${kind}/${row.id}`; } }, '詳情'),
          ' ',
          el('button', {
            class: 'btn btn-ghost',
            onclick: () => toggleActive(row.id, !row.is_active),
          }, row.is_active ? '停用' : '啟用'),
        )
      );
    });

    const tbody = el('tbody', {}, ...bodyRows);
    tableWrap.replaceChildren(el('table', {}, header, tbody));
  }

  async function toggleActive(id, isActive) {
    try {
      await api.put(`/api/${kind}s/${id}`, { is_active: isActive ? 1 : 0 });
      await load();
    } catch (err) {
      alert(err.message || '操作失敗');
    }
  }

  await load();
}

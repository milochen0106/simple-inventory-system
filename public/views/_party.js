// 供應商／客戶共用：供應商／客戶詳情的骨架與純函式。
import { api } from '../lib/api.mjs';
import { el, twdMoney, alertDialog, confirmDialog } from '../lib/dom.mjs';
import { canWrite } from '../lib/role.mjs';

/** 將 getParty 回傳的總額轉成顯示用文字（純函式，可測）。 */
export function buildPartySummary(party) {
  const totalCents = Number(party.total_cents ?? 0);
  const unpaidCents = Number(party.unpaid_cents ?? 0);
  const thisMonthReceived = Number(party.this_month_received ?? 0);
  const lastMonthUnreceived = Number(party.last_month_unreceived ?? 0);
  const thisMonthTotal = Number(party.this_month_total ?? 0);

  return {
    totalText: twdMoney(totalCents),
    unpaidText: twdMoney(unpaidCents),
    thisMonthReceivedText: twdMoney(thisMonthReceived),
    lastMonthUnreceivedText: twdMoney(lastMonthUnreceived),
    thisMonthTotalText: twdMoney(thisMonthTotal),
    isOverdue: unpaidCents > 0,
  };
}

/** 統一編號檢核（財政部邏輯乘數，純函式；後端為最終檢核）。空白視為未填。 */
export function isValidTaxId(value) {
  const taxId = String(value ?? '').trim();
  if (!/^\d{8}$/.test(taxId)) return false;
  const multipliers = [1, 2, 1, 2, 1, 2, 4, 1];
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    const product = Number(taxId[i]) * multipliers[i];
    sum += Math.floor(product / 10) + (product % 10);
  }
  return sum % 10 === 0 || (taxId[6] === '7' && (sum + 1) % 10 === 0);
}

/** 將表單值整理成 API payload（純函式，可測）。 */
export function buildPartyPayload(form, kind) {
  const payload = {
    name: String(form.name ?? '').trim(),
    contact: String(form.contact ?? '').trim(),
    phone: String(form.phone ?? '').trim(),
    mobile: String(form.mobile ?? '').trim(),
    fax: String(form.fax ?? '').trim(),
    address: String(form.address ?? '').trim(),
    tax_id: String(form.tax_id ?? '').trim(),
    note: String(form.note ?? '').trim(),
  };
  if (kind === 'supplier') {
    let pt = String(form.payment_type ?? 'monthly').trim() || 'monthly';
    if (pt === '__custom__') {
      pt = String(form.payment_custom ?? '').trim() || 'monthly';
    }
    payload.payment_type = pt;
  }
  return payload;
}

/** 建立供應商／客戶列表列資料。 */
export function buildPartyRows(parties) {
  return parties.map((p) => ({
    id: p.id,
    name: p.name,
    contact: p.contact ?? '',
    phone: p.phone ?? '',
    mobile: p.mobile ?? '',
    fax: p.fax ?? '',
    address: p.address ?? '',
    tax_id: p.tax_id ?? '',
    payment_type: p.payment_type ?? '',
    is_active: p.is_active ?? 1,
    total_cents: Number(p.total_cents ?? 0),
    unpaid_cents: Number(p.unpaid_cents ?? 0),
    this_month_total: Number(p.this_month_total ?? 0),
    last_month_unreceived: Number(p.last_month_unreceived ?? 0),
    this_month_received: Number(p.this_month_received ?? 0),
    doc_count: Number(p.doc_count ?? 0),
    summary: buildPartySummary(p),
  }));
}

/** 渲染供應商／客戶列表、新增與詳情頁面（kind = 'supplier' 或 'customer'）。 */
export async function renderParties(kind, element, params) {
  if (params?.id === 'new') {
    return renderPartyForm(kind, element, null);
  }
  if (params?.id) {
    return renderPartyDetail(kind, element, params.id);
  }
  return renderPartyList(kind, element);
}

async function renderPartyList(kind, element) {
  const partyLabel = kind === 'supplier' ? '供應商' : '客戶';
  const searchInput = el('input', {
    type: 'search',
    class: 'search-input',
    placeholder: `搜尋${partyLabel}名稱、聯絡人、電話、手機、地址…`,
  });

  const activeOnly = el('input', { type: 'checkbox', checked: true, id: `${kind}-active-only` });

  const toolbar = el('div', { class: 'toolbar' },
    el('div', { class: 'toolbar-group' },
      el('label', { class: 'toolbar-label' }, '搜尋'),
      searchInput,
    ),
    el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '13px', color: 'var(--ink-soft)' } },
      activeOnly, '只顯示啟用',
    ),
    el('div', { class: 'toolbar-spacer' }),
    ...(canWrite() ? [el('button', {
      class: 'btn btn-primary',
      onclick: () => { location.hash = `#/${kind}s/new`; },
    }, `+ 新增${partyLabel}`)] : []),
  );

  const tableWrap = el('div', { id: `${kind}-table-wrap` });
  element.replaceChildren(toolbar, tableWrap);

  let parties = [];

  async function load() {
    try {
      const qs = activeOnly.checked ? '' : '?includeInactive=true';
      parties = await api.get(`/api/${kind}s${qs}`);
      renderTable();
    } catch (err) {
      tableWrap.replaceChildren(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '載入失敗'),
          el('div', { class: 'empty-state-desc' }, err.message),
        )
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
        || String(p.mobile ?? '').toLowerCase().includes(q)
        || String(p.fax ?? '').toLowerCase().includes(q)
        || String(p.address ?? '').toLowerCase().includes(q)
        || String(p.tax_id ?? '').toLowerCase().includes(q);
    });

    const rows = buildPartyRows(filtered);

    if (rows.length === 0) {
      tableWrap.replaceChildren(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, `沒有符合的${partyLabel}`),
          el('div', { class: 'empty-state-desc' }, '調整搜尋條件，或新增一筆資料。'),
        )
      );
      return;
    }

    // 動態建構欄位：供應商額外加「結帳方式」欄
    const extraCols = kind === 'supplier'
      ? [el('th', {}, '結帳方式')]
      : [];

    const headerCols = [
      el('th', {}, '名稱'),
      el('th', {}, '聯絡人'),
      el('th', {}, '手機/家用電話'),
      el('th', {}, '地址'),
      ...extraCols,
      el('th', { class: 'numeric' }, kind === 'supplier' ? '未付款' : '未收款'),
      ...(kind === 'customer' ? [el('th', {}, '本期收付')] : []),
      el('th', {}, '狀態'),
      el('th', {}, '操作'),
    ].filter(Boolean);

    const header = el('thead', {}, el('tr', {}, ...headerCols));

    const bodyRows = rows.map((row) => {
      const summary = row.summary;
      const statusBadge = row.is_active
        ? el('span', { class: 'badge badge-ok' }, '啟用')
        : el('span', { class: 'badge badge-muted' }, '停用');
      const phoneText = row.mobile || row.phone || '—';
      const addressText = row.address
        ? (row.address.length > 18 ? `${row.address.slice(0, 18)}…` : row.address)
        : '—';

      // 建立該列的 cells
      const cells = [
        el('td', { style: { fontWeight: '600' } }, row.name),
        el('td', {}, row.contact || '—'),
        el('td', { class: 'mono', style: { fontSize: '13px' } }, phoneText),
        el('td', { style: { fontSize: '13px', maxWidth: '220px' } }, addressText),
        ...(kind === 'supplier'
          ? [el('td', {}, el('span', { class: row.payment_type === 'prepaid' ? 'badge badge-warn' : 'badge badge-muted' }, row.payment_type === 'prepaid' ? '現付' : '月結'))]
          : []),
        el('td', { class: 'numeric', style: summary.isOverdue ? { color: 'var(--danger)', fontWeight: '600' } : {} },
          summary.unpaidText,
        ),
        ...(kind === 'supplier'
          ? []
          : [el('td', { style: { fontSize: '13px', lineHeight: '1.4' } },
            el('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
              el('div', { style: { display: 'flex', alignItems: 'baseline', gap: '6px' } },
                el('span', { class: 'badge badge-ok' }, twdMoney(row.this_month_received > 0 ? row.this_month_received : 0)),
                el('span', { style: { fontSize: '11px', color: 'var(--muted)', whiteSpace: 'nowrap' } }, '本期收'),
              ),
              el('div', { style: { display: 'flex', alignItems: 'baseline', gap: '6px' } },
                el('span', { class: row.last_month_unreceived > 0 ? 'badge badge-warn' : 'badge badge-muted' }, twdMoney(row.last_month_unreceived > 0 ? row.last_month_unreceived : 0)),
                el('span', { style: { fontSize: '11px', color: 'var(--muted)', whiteSpace: 'nowrap' } }, '上期未付'),
              ),
            )
          )
        ]),
      el('td', {}, statusBadge),
      el('td', {},
        el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          el('button', { class: 'btn btn-ghost btn-sm', onclick: () => { location.hash = `#/${kind}s/${row.id}`; } }, '詳情'),
          ...(canWrite() ? [el('button', {
            class: row.is_active ? 'btn btn-danger btn-sm' : 'btn btn-primary btn-sm',
            onclick: () => toggleActive(row.id, !row.is_active),
          }, row.is_active ? '停用' : '啟用')] : []),
        )
      )
      ];

      return el('tr', {}, ...cells);
    });

    tableWrap.replaceChildren(
      el('div', { class: 'table-wrap' },
        el('table', {}, header, el('tbody', {}, ...bodyRows))
      )
    );
  }

  async function toggleActive(id, isActive) {
    try {
      await api.put(`/api/${kind}s/${id}`, { is_active: isActive ? 1 : 0 });
      await load();
    } catch (err) {
      await alertDialog({ title: '操作失敗', message: err.message || '操作失敗', tone: 'error' });
    }
  }

  searchInput.addEventListener('input', renderTable);
  activeOnly.addEventListener('change', load);

  await load();
}

/** 供應商／客戶新增/編輯頁面。 */
async function renderPartyForm(kind, element, party) {
  const partyLabel = kind === 'supplier' ? '供應商' : '客戶';
  const isNew = !party;

  const nameInput = el('input', { type: 'text', value: party?.name ?? '', placeholder: `${partyLabel}名稱（必填）` });
  const contactInput = el('input', { type: 'text', value: party?.contact ?? '', placeholder: '聯絡人' });
  const phoneInput = el('input', { type: 'text', value: party?.phone ?? '', placeholder: '家用電話' });
  const mobileInput = el('input', { type: 'text', value: party?.mobile ?? '', placeholder: '手機號碼' });
  const faxInput = el('input', { type: 'text', value: party?.fax ?? '', placeholder: '傳真號碼' });
  const taxIdInput = el('input', { type: 'text', value: party?.tax_id ?? '', placeholder: '統一編號（8 碼，選填）', maxlength: '8' });
  const taxIdHint = el('span', { style: { fontSize: '11px', color: 'var(--muted)', marginTop: '2px', display: 'block' } });
  const updateTaxIdHint = () => {
    const value = taxIdInput.value.trim();
    if (!value) {
      taxIdHint.textContent = '個人客戶可留空；公司客戶請填 8 碼統一編號。';
      taxIdHint.style.color = 'var(--muted)';
    } else if (isValidTaxId(value)) {
      taxIdHint.textContent = '統一編號檢核通過。';
      taxIdHint.style.color = 'var(--muted)';
    } else {
      taxIdHint.textContent = '統一編號檢核不通過，請確認 8 碼數字是否正確。';
      taxIdHint.style.color = 'var(--danger)';
    }
  };
  taxIdInput.addEventListener('input', updateTaxIdHint);
  updateTaxIdHint();
  const addressInput = el('input', { type: 'text', value: party?.address ?? '', placeholder: '地址' });
  const paymentSelect = el('select', {},
    el('option', { value: 'monthly' }, '月結'),
    el('option', { value: 'prepaid' }, '現付'),
    el('option', { value: '__custom__' }, '自訂…'),
  );
  if (party?.payment_type) paymentSelect.value = party.payment_type;
  const paymentCustomInput = el('input', { type: 'text', value: party?.payment_type && !['monthly', 'prepaid'].includes(party.payment_type) ? party.payment_type : '', placeholder: '例如：週結、貨到付款', style: { display: paymentSelect.value === '__custom__' ? 'block' : 'none', marginTop: '6px' } });
  const noteInput = el('input', { type: 'text', value: party?.note ?? '', placeholder: '備註' });
  const errorBox = el('div', { class: 'field-error', style: { display: 'none' } });

  const form = el('form', {
    class: 'form-grid',
    style: { maxWidth: '720px' },
    onsubmit: async (e) => {
      e.preventDefault();
      errorBox.style.display = 'none';
      const payload = buildPartyPayload({
        name: nameInput.value,
        contact: contactInput.value,
        phone: phoneInput.value,
        mobile: mobileInput.value,
        fax: faxInput.value,
        address: addressInput.value,
        tax_id: taxIdInput.value,
        note: noteInput.value,
        payment_type: paymentSelect.value,
        payment_custom: paymentCustomInput.value,
      }, kind);

      if (!payload.name) {
        errorBox.textContent = '名稱不可空白';
        errorBox.style.display = 'block';
        return;
      }
      if (payload.tax_id && payload.tax_id !== String(party?.tax_id ?? '').trim() && !isValidTaxId(payload.tax_id)) {
        errorBox.textContent = '統一編號檢核不通過，請確認（須為 8 碼數字且檢核碼正確）。';
        errorBox.style.display = 'block';
        return;
      }

      try {
        // L5：同名或同統編先警示確認（不阻擋建立）。
        const existing = await api.get(`/api/${kind}s?includeInactive=true`).catch(() => []);
        const duplicates = (existing ?? []).filter((p) =>
          (isNew || Number(p.id) !== Number(party.id))
          && (p.name === payload.name || (payload.tax_id && p.tax_id === payload.tax_id)));
        if (duplicates.length) {
          const ok = await confirmDialog({
            title: '可能重複的主檔',
            message: `已有同名或同統編的${partyLabel}：${duplicates.map((p) => `${p.name}${p.tax_id ? `（統編 ${p.tax_id}）` : ''}`).join('、')}。確定仍要儲存嗎？選錯主檔會使帳掛錯戶。`,
            confirmText: '仍要儲存',
          });
          if (!ok) return;
        }
        if (isNew) {
          await api.post(`/api/${kind}s`, payload);
        } else {
          await api.put(`/api/${kind}s/${party.id}`, payload);
        }
        location.hash = `#/${kind}s`;
      } catch (err) {
        errorBox.textContent = err.message || '儲存失敗';
        errorBox.style.display = 'block';
      }
    },
  },
    formField('名稱 *', nameInput),
    formField('聯絡人', contactInput),
    formField('家用電話', phoneInput),
    formField('手機', mobileInput),
    formField('傳真', faxInput),
    formField('統編', el('div', {}, taxIdInput, taxIdHint)),
    formField('地址', addressInput),
    ...(kind === 'supplier' ? [formField('結帳方式', el('div', {}, paymentSelect, paymentCustomInput))] : []),
    formField('備註', noteInput),
    el('div', { style: { gridColumn: '1 / -1' } }, errorBox),
    el('div', { style: { gridColumn: '1 / -1', display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
      el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { location.hash = `#/${kind}s`; } }, '取消'),
      ...(canWrite() ? [el('button', { type: 'submit', class: 'btn btn-primary' }, isNew ? `新增${partyLabel}` : '儲存變更')] : []),
    ),
  );

  paymentSelect.addEventListener('change', () => {
    paymentCustomInput.style.display = paymentSelect.value === '__custom__' ? 'block' : 'none';
  });

  if (isNew) {
    element.replaceChildren(
      el('div', { class: 'section-header', style: { marginBottom: '20px' } },
        el('h2', { class: 'section-title' }, `新增${partyLabel}`),
      ),
      form,
    );
  }
  return form;
}

function formField(label, input) {
  return el('div', { class: 'form-field' }, el('label', {}, label), input);
}

/** 供應商／客戶詳情頁面。 */
async function renderPartyDetail(kind, element, id) {
  const partyLabel = kind === 'supplier' ? '供應商' : '客戶';
  element.replaceChildren(
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…'))
  );

  try {
    const [party, ledger] = await Promise.all([
      api.get(`/api/${kind}s/${id}`),
      api.get(`/api/ledger/${kind}/${id}`),
    ]);
    const summary = buildPartySummary(party);
    const editForm = await renderPartyForm(kind, element, party);
    const rows = ledger?.rows ?? [];
    const entries = ledger?.entries ?? [];

    element.replaceChildren(
      el('div', { class: 'section' },
        el('div', { class: 'section-header' },
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
            el('h2', { class: 'section-title', style: { margin: 0 } }, party.name),
            el('span', { class: 'badge badge-muted' }, partyLabel),
          ),
        ),
        el('div', { class: 'info-bar' },
          el('div', { class: 'info-bar-item' },
            el('span', { class: 'info-bar-label' }, '累計金額'),
            el('span', { class: 'info-bar-value' }, summary.totalText),
          ),
          el('div', { class: 'info-bar-item' },
            el('span', { class: 'info-bar-label' }, kind === 'supplier' ? '未付款' : '未收款'),
            el('span', { class: `info-bar-value ${summary.isOverdue ? 'danger' : ''}`.trim() }, summary.unpaidText),
          ),
          ...(kind === 'supplier'
            ? [el('div', { class: 'info-bar-item' },
              el('span', { class: 'info-bar-label' }, '本月應付'),
              el('span', { class: 'info-bar-value' }, summary.thisMonthReceivedText > 0 ? summary.thisMonthReceivedText : '0'),
            )]
            : [el('div', { class: 'info-bar-item' },
              el('span', { class: 'info-bar-label' }, '本月收入'),
              el('span', { class: 'info-bar-value' }, summary.thisMonthTotalText > 0 ? summary.thisMonthTotalText : '0'),
            )]
          ),
          ...(kind === 'supplier'
            ? [el('div', { class: 'info-bar-item' },
              el('span', { class: 'info-bar-label' }, '上月未付'),
              el('span', { class: 'info-bar-value' }, summary.lastMonthUnreceivedText > 0 ? summary.lastMonthUnreceivedText : '0'),
            )]
            : []
          ),
        ),
        editForm,
      ),
      el('section', { class: 'section' },
        el('div', { class: 'section-header' },
          el('h3', { class: 'section-title' }, '往來明細'),
        ),
        entries.length <= 1 && rows.length === 0
          ? el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '尚無交易紀錄。'))
          : el('div', { class: 'table-wrap' },
            // L3：逐筆流水（期初＋單據－退貨－收付款＋退款＝期末餘額）。
            el('table', {},
              el('thead', {},
                el('tr', {},
                  el('th', {}, '日期'),
                  el('th', {}, '類型'),
                  el('th', {}, '單號'),
                  el('th', { class: 'numeric' }, '增加'),
                  el('th', { class: 'numeric' }, '減少'),
                  el('th', { class: 'numeric' }, '餘額'),
                )
              ),
              el('tbody', {},
                ...entries.map((entry) => el('tr', {
                  class: entry.type === 'opening' ? 'total-row' : '',
                },
                  el('td', {}, entry.date ?? '—'),
                  el('td', {}, entry.label),
                  el('td', { class: 'mono', style: { fontSize: '13px' } }, entry.doc_no ?? '—'),
                  el('td', { class: 'numeric' }, entry.amount == null ? '—' : (entry.type !== 'opening' && Number(entry.amount) > 0 ? twdMoney(entry.amount) : '—')),
                  el('td', { class: 'numeric' }, entry.amount == null ? '—' : (entry.type !== 'opening' && Number(entry.amount) < 0 ? twdMoney(-entry.amount) : '—')),
                  el('td', { class: 'numeric', style: { fontWeight: '600' } }, entry.balance == null ? '—' : twdMoney(entry.balance)),
                ))
              )
            )
          ),
        ),
    );
  } catch (err) {
    element.replaceChildren(
      el('div', { class: 'empty-state' },
        el('div', { class: 'empty-state-title' }, '載入失敗'),
        el('div', { class: 'empty-state-desc' }, err.message),
      ),
      el('div', { style: { marginTop: '16px' } },
        el('button', { class: 'btn btn-ghost', onclick: () => { location.hash = `#/${kind}s`; } }, '← 返回列表'),
      ),
    );
  }
}

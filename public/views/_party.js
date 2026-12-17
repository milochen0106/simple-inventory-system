// 供應商／客戶共用：供應商／客戶詳情的骨架與純函式。
import { api } from '../lib/api.mjs';
import { el, twdMoney, alertDialog, confirmDialog } from '../lib/dom.mjs';
import { canWrite } from '../lib/role.mjs';
import { parseAmountOrThrow } from '../../shared/domain.mjs';

/** 付款條件中文摘要（純函式）。 */
export function paymentTermsLabel(party) {
  const type = party?.payment_term_type
    ?? (party?.payment_type === 'prepaid' ? 'prepaid' : 'monthly');
  if (type === 'prepaid') return '預付';
  if (type === 'custom') return `自訂 ${party?.payment_custom_days ?? 30} 天`;
  const rule = party?.payment_due_rule === 'next_month_day'
    ? `次月 ${party?.payment_due_day} 日到期`
    : party?.payment_due_rule === 'days_after_cutoff'
      ? `結帳日後 ${party?.payment_custom_days ?? 30} 天到期`
      : '次月月底到期';
  return `月結（${party?.payment_cutoff_day ?? 25} 日結帳、${rule}）`;
}

/** 將 getParty 回傳的總額轉成顯示用文字（純函式，可測）。 */
export function buildPartySummary(party) {
  const totalCents = Number(party.total_cents ?? 0);
  const unpaidCents = Number(party.unpaid_cents ?? 0);
  const thisMonthReceived = Number(party.this_month_received ?? 0);
  const lastMonthUnreceived = Number(party.last_month_unreceived ?? 0);
  const thisMonthTotal = Number(party.this_month_total ?? 0);

  const notesCents = Number(party.notes_cents ?? 0);
  return {
    totalText: twdMoney(totalCents),
    unpaidText: twdMoney(unpaidCents),
    notesText: twdMoney(notesCents),
    notesOverdueText: twdMoney(party.notes_overdue_cents ?? 0),
    exposureText: twdMoney(party.exposure_cents ?? unpaidCents + notesCents),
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
  // Sprint 10 M2/M3：付款條件結構化＋信用額度（客戶）。
  if (form.payment_term_type) {
    payload.payment_term_type = form.payment_term_type;
    payload.payment_cutoff_day = form.payment_cutoff_day ?? 25;
    payload.payment_due_rule = form.payment_due_rule ?? 'next_month_end';
    payload.payment_due_day = form.payment_due_day ?? null;
    payload.payment_custom_days = form.payment_custom_days ?? null;
  }
  if (kind === 'customer' && form.credit_limit_twd !== undefined) {
    payload.credit_limit_twd = form.credit_limit_twd;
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
    payment_term_type: p.payment_term_type ?? null,
    payment_cutoff_day: p.payment_cutoff_day ?? 25,
    payment_due_rule: p.payment_due_rule ?? 'next_month_end',
    payment_due_day: p.payment_due_day ?? null,
    payment_custom_days: p.payment_custom_days ?? null,
    credit_limit_twd: p.credit_limit_twd ?? null,
    credit_usage_ratio: p.credit_usage_ratio ?? null,
    credit_over_twd: Number(p.credit_over_twd ?? 0),
    overdue_cents: Number(p.overdue_cents ?? 0),
    overdue_count: Number(p.overdue_count ?? 0),
    is_active: p.is_active ?? 1,
    total_cents: Number(p.total_cents ?? 0),
    unpaid_cents: Number(p.unpaid_cents ?? 0),
    notes_cents: Number(p.notes_cents ?? 0),
    notes_overdue_cents: Number(p.notes_overdue_cents ?? 0),
    exposure_cents: Number(p.exposure_cents ?? 0),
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
    const extraCols = [el('th', {}, '付款條件')];

    const headerCols = [
      el('th', {}, '名稱'),
      el('th', {}, '聯絡人'),
      el('th', {}, '手機/家用電話'),
      el('th', {}, '地址'),
      ...extraCols,
      el('th', { class: 'numeric' }, kind === 'supplier' ? '未付款' : '未收款'),
      el('th', { class: 'numeric' }, '逾期未收付'),
      ...(kind === 'customer' ? [el('th', {}, '信用額度使用')] : []),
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
        el('td', { style: { fontSize: '13px' } },
          el('span', { class: row.payment_term_type === 'prepaid' ? 'badge badge-warn' : 'badge badge-muted' },
            paymentTermsLabel(row))),
        el('td', { class: 'numeric', style: summary.isOverdue ? { color: 'var(--danger)', fontWeight: '600' } : {} },
          summary.unpaidText,
        ),
        el('td', {
          class: 'numeric',
          style: row.overdue_cents > 0 ? { color: 'var(--danger)', fontWeight: '600' } : {},
        }, row.overdue_cents > 0 ? `${twdMoney(row.overdue_cents)}（${row.overdue_count} 張）` : '—'),
        ...(kind === 'customer' ? [el('td', { style: { fontSize: '13px' } },
          row.credit_limit_twd == null ? '不設限'
            : `${twdMoney(row.unpaid_cents)} / ${twdMoney(row.credit_limit_twd)}`
              + `（${row.credit_usage_ratio == null ? '—' : `${Math.round(row.credit_usage_ratio * 100)}%`}）`
              + (row.credit_over_twd > 0 ? ` 超額 ${twdMoney(row.credit_over_twd)}` : ''))] : []),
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
  // Sprint 10 M2：付款條件結構化（月結/預付/自訂天數、結帳日、到期規則）。
  const termTypeSelect = el('select', { 'aria-label': '付款條件類型' },
    el('option', { value: 'monthly' }, '月結'),
    el('option', { value: 'prepaid' }, '預付'),
    el('option', { value: 'custom' }, '自訂天數'),
  );
  termTypeSelect.value = party?.payment_term_type
    ?? (party?.payment_type === 'prepaid' ? 'prepaid' : 'monthly');
  const cutoffInput = el('input', {
    type: 'number', min: '1', max: '31', value: party?.payment_cutoff_day ?? 25,
    'aria-label': '月結結帳日', style: { width: '90px' },
  });
  const dueRuleSelect = el('select', { 'aria-label': '到期規則' },
    el('option', { value: 'next_month_end' }, '次月月底到期'),
    el('option', { value: 'next_month_day' }, '次月指定日到期'),
    el('option', { value: 'days_after_cutoff' }, '結帳日後 N 天到期'),
  );
  dueRuleSelect.value = party?.payment_due_rule ?? 'next_month_end';
  const dueDayInput = el('input', {
    type: 'number', min: '1', max: '31', value: party?.payment_due_day ?? '',
    placeholder: '次月幾日', 'aria-label': '次月到期日', style: { width: '110px' },
  });
  const customDaysInput = el('input', {
    type: 'number', min: '0', value: party?.payment_custom_days ?? '',
    placeholder: '天數', 'aria-label': '自訂天數', style: { width: '110px' },
  });
  const termsHint = el('span', { style: { fontSize: '11px', color: 'var(--muted)', display: 'block', marginTop: '2px' } },
    '月結：結帳日預設 25 日（配合 26–25 月結期），到期暫定次月月底，可逐對象調整；改條件不回溯既有單據到期日。');
  const monthlyRow = el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px', alignItems: 'center' } },
    el('span', { style: { fontSize: '13px' } }, '結帳日'), cutoffInput,
    el('span', { style: { fontSize: '13px' } }, '日'), dueRuleSelect, dueDayInput, customDaysInput);
  const syncTermsVisibility = () => {
    monthlyRow.style.display = termTypeSelect.value === 'monthly' ? 'flex' : 'none';
    dueDayInput.style.display = dueRuleSelect.value === 'next_month_day' ? '' : 'none';
    customDaysInput.style.display = (termTypeSelect.value === 'custom'
      || dueRuleSelect.value === 'days_after_cutoff') ? '' : 'none';
    if (termTypeSelect.value === 'custom') {
      monthlyRow.style.display = 'flex';
      cutoffInput.style.display = 'none';
      dueRuleSelect.style.display = 'none';
    } else {
      cutoffInput.style.display = '';
      dueRuleSelect.style.display = '';
    }
  };
  termTypeSelect.addEventListener('change', syncTermsVisibility);
  dueRuleSelect.addEventListener('change', syncTermsVisibility);
  syncTermsVisibility();
  const creditInput = el('input', {
    type: 'text',
    value: party?.credit_limit_twd != null ? String(Number(party.credit_limit_twd) / 100) : '',
    placeholder: '信用額度（TWD，空白/0 = 不設限）', 'aria-label': '信用額度',
  });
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
        payment_type: termTypeSelect.value,
        payment_term_type: termTypeSelect.value,
        payment_cutoff_day: Number(cutoffInput.value || 25),
        payment_due_rule: dueRuleSelect.value,
        payment_due_day: dueDayInput.value === '' ? null : Number(dueDayInput.value),
        payment_custom_days: customDaysInput.value === '' ? null : Number(customDaysInput.value),
        credit_limit_twd: kind === 'customer'
          ? (creditInput.value.trim() === '' ? null
            : parseAmountOrThrow(creditInput.value, '信用額度'))
          : undefined,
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
    formField('付款條件', el('div', {}, termTypeSelect, monthlyRow, termsHint)),
    ...(kind === 'customer' ? [formField('信用額度', el('div', {}, creditInput,
      el('span', { style: { fontSize: '11px', color: 'var(--muted)', display: 'block', marginTop: '2px' } },
        '超額或有逾期未收時銷貨跳警示、備註必填，不硬擋。')))] : []),
    formField('備註', noteInput),
    el('div', { style: { gridColumn: '1 / -1' } }, errorBox),
    el('div', { style: { gridColumn: '1 / -1', display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
      el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { location.hash = `#/${kind}s`; } }, '取消'),
      ...(canWrite() ? [el('button', { type: 'submit', class: 'btn btn-primary' }, isNew ? `新增${partyLabel}` : '儲存變更')] : []),
    ),
  );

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
            el('span', { class: 'info-bar-label' }, kind === 'supplier' ? '應付帳款' : '應收帳款'),
            el('span', { class: `info-bar-value ${summary.isOverdue ? 'danger' : ''}`.trim() }, summary.unpaidText),
          ),
          el('div', { class: 'info-bar-item' },
            el('span', { class: 'info-bar-label' }, kind === 'supplier' ? '應付票據（未兌現）' : '應收票據（未兌現）'),
            el('span', { class: 'info-bar-value' },
              Number(party.notes_overdue_cents ?? 0) > 0
                ? `${summary.notesText}（逾期未兌現 ${summary.notesOverdueText}）` : summary.notesText),
          ),
          el('div', { class: 'info-bar-item' },
            el('span', { class: 'info-bar-label' }, '總曝險'),
            el('span', { class: 'info-bar-value' }, summary.exposureText),
          ),
          ...(kind === 'supplier'
            ? [el('div', { class: 'info-bar-item' },
              el('span', { class: 'info-bar-label' },
                `本期應付（${party.stats_period_start ?? ''}～${party.stats_period_end ?? ''}）`),
              el('span', { class: 'info-bar-value' }, summary.thisMonthTotalText),
            )]
            : [el('div', { class: 'info-bar-item' },
              el('span', { class: 'info-bar-label' },
                `本期收入（${party.stats_period_start ?? ''}～${party.stats_period_end ?? ''}）`),
              el('span', { class: 'info-bar-value' }, summary.thisMonthTotalText),
            )]
          ),
          ...(kind === 'supplier'
            ? [el('div', { class: 'info-bar-item' },
              el('span', { class: 'info-bar-label' },
                `上期未付（${party.stats_last_period_start ?? ''}～${party.stats_last_period_end ?? ''}）`),
              el('span', { class: 'info-bar-value' }, summary.lastMonthUnreceivedText),
            )]
            : []
          ),
        ),
        el('div', { class: 'info-bar' },
          el('div', { class: 'info-bar-item' },
            el('span', { class: 'info-bar-label' }, '付款條件'),
            el('span', { class: 'info-bar-value' }, paymentTermsLabel(party)),
          ),
          el('div', { class: 'info-bar-item' },
            el('span', { class: 'info-bar-label' }, kind === 'supplier' ? '逾期未付' : '逾期未收'),
            el('span', { class: `info-bar-value ${Number(party.overdue_cents ?? 0) > 0 ? 'danger' : ''}`.trim() },
              Number(party.overdue_cents ?? 0) > 0
                ? `${twdMoney(party.overdue_cents)}（${party.overdue_count} 張）` : '—'),
          ),
          ...(kind === 'customer' ? [el('div', { class: 'info-bar-item' },
            el('span', { class: 'info-bar-label' }, '信用額度'),
            el('span', { class: 'info-bar-value' },
              party.credit_limit_twd == null ? '不設限'
                : `${twdMoney(party.exposure_cents ?? party.unpaid_cents)} / ${twdMoney(party.credit_limit_twd)}`
                  + `（${party.credit_usage_ratio == null ? '—' : `${Math.round(party.credit_usage_ratio * 100)}%`}）`),
          )] : []),
        ),
        editForm,
      ),
      ...(kind === 'customer' ? [priceHistorySection(id)] : []),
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

/** F4：客戶詳情價格歷史（誰、何時、舊→新、生效日）；reader 金額由後端遮蔽。 */
function priceHistorySection(customerId) {
  const wrap = el('section', { class: 'section' },
    el('div', { class: 'section-header' },
      el('h3', { class: 'section-title' }, '客戶別價格歷史')),
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')));
  const actionLabel = { create: '新增', update: '修改', delete: '刪除（結束生效）', migration: '遷移起點' };
  api.get(`/api/customer-prices/history?customer_id=${encodeURIComponent(customerId)}`)
    .then((rows) => {
      if (!rows.length) {
        wrap.replaceChildren(
          el('div', { class: 'section-header' },
            el('h3', { class: 'section-title' }, '客戶別價格歷史')),
          el('div', { class: 'empty-state' },
            el('div', { class: 'empty-state-desc' }, '尚無價格歷史。')));
        return;
      }
      wrap.replaceChildren(
        el('div', { class: 'section-header' },
          el('h3', { class: 'section-title' }, '客戶別價格歷史')),
        el('div', { class: 'table-wrap' }, el('table', {},
          el('thead', {}, el('tr', {},
            el('th', {}, '商品'), el('th', {}, '動作'),
            el('th', { class: 'numeric' }, '舊價'), el('th', { class: 'numeric' }, '新價'),
            el('th', {}, '生效日'), el('th', {}, '變更者'), el('th', {}, '變更時間'),
            el('th', {}, '備註'))),
          el('tbody', {}, ...rows.map((r) => el('tr', {},
            el('td', {}, r.product_name ?? `#${r.product_id}`),
            el('td', {}, actionLabel[r.action] ?? r.action),
            el('td', { class: 'numeric' }, r.old_price_twd == null ? '—' : twdMoney(r.old_price_twd)),
            el('td', { class: 'numeric' }, r.new_price_twd == null ? '—' : twdMoney(r.new_price_twd)),
            el('td', {}, r.effective_from),
            el('td', {}, r.changed_by_name ?? '系統／遷移'),
            el('td', {}, String(r.changed_at ?? '').replace('T', ' ').slice(0, 19)),
            el('td', {}, r.note ?? '—')))))));
    })
    .catch((err) => {
      wrap.replaceChildren(
        el('div', { class: 'section-header' },
          el('h3', { class: 'section-title' }, '客戶別價格歷史')),
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-desc' }, err.message || '載入失敗')));
    });
  return wrap;
}

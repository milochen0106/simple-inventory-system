// D9 退貨折讓頁：列表、建立（可帶入原單明細）、詳情與折讓單號回填。
import { api } from '../lib/api.mjs';
import { el, money, twdMoney, lineItemCell, confirmDialog, alertDialog, partyOptionLabel } from '../lib/dom.mjs';
import { canWrite, isAdmin } from '../lib/role.mjs';
import { lineAmount, taxOf, parseAmountOrThrow } from '../../shared/domain.mjs';
import { createPager } from '../lib/pager.mjs';
import { createProductPicker } from '../lib/product-picker.mjs';
import { taxRateSelect } from './_payments.js';
import { attachmentSection } from '../lib/attachments.mjs';

export const RETURN_TYPE_LABELS = { sales_return: '銷貨退貨', purchase_return: '進貨退貨' };
export const SETTLEMENT_LABELS = { offset: '沖抵餘額', refund: '退款', pending: '待處理' };

/** 建立退貨列表 API 查詢字串（純函式）。 */
export function buildReturnListQuery({ q = '', type = '', from = '', to = '', page = '', page_size = '' } = {}) {
  const qs = new URLSearchParams();
  if (q) qs.set('q', q);
  if (type) qs.set('type', type);
  if (from) qs.set('from', from);
  if (to) qs.set('to', to);
  if (page !== '' && page != null) qs.set('page', String(page));
  if (page_size !== '' && page_size != null) qs.set('page_size', String(page_size));
  return qs.toString();
}

/** 退貨明細依類型檢查：進貨退貨不可包含 set 套件（純函式）。 */
export function validateReturnRowsForType(type, rows = []) {
  const errors = [];
  if (type === 'purchase_return') {
    rows.forEach((row, index) => {
      if (row && row.product_id && row.product_type === 'set') {
        errors.push(`第 ${index + 1} 列為 set 套件，進貨退貨不可退 set，請改退組成零件`);
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

function formGroup(label, control, style = {}) {
  return el('div', { class: 'form-group', style }, el('label', {}, label), control);
}

function todayStr() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function centsToInput(cents) {
  if (cents == null) return '';
  return (Number(cents) / 100).toFixed(2).replace(/\.?0+$/, '');
}

/** 退貨列表視圖。 */
export async function renderReturns(element) {
  const searchInput = el('input', { type: 'search', class: 'search-input', placeholder: '搜尋退貨單號、折讓單號或備註…' });
  const typeSelect = el('select', { style: { minWidth: '140px' } },
    el('option', { value: '' }, '全部類型'),
    el('option', { value: 'sales_return' }, '銷貨退貨'),
    el('option', { value: 'purchase_return' }, '進貨退貨'),
  );
  const fromInput = el('input', { type: 'date', style: { width: '150px' } });
  const toInput = el('input', { type: 'date', style: { width: '150px' } });

  const toolbar = el('div', { class: 'toolbar' },
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '搜尋'), searchInput),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '類型'), typeSelect),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '起日'), fromInput),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '迄日'), toInput),
    el('div', { class: 'toolbar-spacer' }),
    ...(canWrite() ? [el('button', { class: 'btn btn-primary', onclick: () => { location.hash = '#/returns/new'; } }, '+ 新增退貨')] : []),
  );
  const tableWrap = el('div', { id: 'returns-table-wrap' });
  let currentPage = 1;
  const pager = createPager((page) => { currentPage = page; load(); });
  element.replaceChildren(toolbar, tableWrap, pager.element);

  async function load() {
    tableWrap.replaceChildren(el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')));
    try {
      const q = buildReturnListQuery({
        q: searchInput.value.trim(), type: typeSelect.value,
        from: fromInput.value, to: toInput.value,
        page: currentPage, page_size: 50,
      });
      const pageResult = await api.getPage(`/api/returns?${q}`);
      pager.update(pageResult.meta);
      renderTable(pageResult.rows);
    } catch (err) {
      tableWrap.replaceChildren(el('div', { class: 'empty-state' },
        el('div', { class: 'empty-state-title' }, '載入失敗'),
        el('div', { class: 'empty-state-desc' }, err.message)));
    }
  }

  function renderTable(rows) {
    if (rows.length === 0) {
      tableWrap.replaceChildren(el('div', { class: 'empty-state' },
        el('div', { class: 'empty-state-title' }, '沒有符合的退貨紀錄'),
        el('div', { class: 'empty-state-desc' }, '調整搜尋條件，或新增一筆退貨。')));
      return;
    }
    const header = el('thead', {}, el('tr', {},
      el('th', {}, '退貨單號'), el('th', {}, '日期'), el('th', {}, '類型'),
      el('th', {}, '往來對象'), el('th', {}, '原單號'),
      el('th', { class: 'numeric' }, '含稅金額'), el('th', {}, '結算'),
      el('th', { class: 'numeric' }, '待處理'), el('th', {}, '折讓單號'), el('th', {}, '操作')));
    const bodyRows = rows.map((row) => el('tr', {},
      el('td', { class: 'mono', style: { fontSize: '13px' } }, row.doc_no),
      el('td', {}, row.date),
      el('td', {}, el('span', { class: row.type === 'sales_return' ? 'badge badge-sale' : 'badge badge-muted' },
        RETURN_TYPE_LABELS[row.type] ?? row.type)),
      el('td', { style: { fontWeight: '500' } }, row.party_name ?? '—'),
      el('td', { class: 'mono', style: { fontSize: '13px' } }, row.original_doc_no ?? '—'),
      el('td', { class: 'numeric' }, row.total_twd == null ? '—' : twdMoney(row.total_twd)),
      el('td', {}, SETTLEMENT_LABELS[row.settlement] ?? row.settlement),
      el('td', { class: 'numeric' },
        row.pending_amount_twd == null ? '—'
          : Number(row.pending_amount_twd) > 0 ? twdMoney(row.pending_amount_twd) : '—'),
      el('td', { class: 'mono', style: { fontSize: '13px' } }, row.allowance_no ?? '未回填'),
      el('td', {}, el('button', {
        class: 'btn btn-ghost btn-sm',
        onclick: () => { location.hash = `#/returns/${row.id}`; },
      }, '詳情'))));
    tableWrap.replaceChildren(el('div', { class: 'table-wrap' },
      el('table', {}, header, el('tbody', {}, ...bodyRows))));
  }

  let searchTimer = null;
  const reload = () => { currentPage = 1; load(); };
  searchInput.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(reload, 150); });
  typeSelect.addEventListener('change', reload);
  fromInput.addEventListener('change', reload);
  toInput.addEventListener('change', reload);
  await load();
}

/** 新增退貨表單。 */
export async function renderReturnForm(element) {
  element.replaceChildren(el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')));
  let customers = [];
  let suppliers = [];
  try {
    [customers, suppliers] = await Promise.all([
      api.get('/api/customers?includeInactive=true'),
      api.get('/api/suppliers?includeInactive=true'),
    ]);
  } catch (err) {
    element.replaceChildren(el('div', { class: 'empty-state' },
      el('div', { class: 'empty-state-title' }, '載入失敗'),
      el('div', { class: 'empty-state-desc' }, err.message)));
    return;
  }

  const typeSelect = el('select', { style: { width: '160px' } },
    el('option', { value: 'sales_return' }, '銷貨退貨'),
    el('option', { value: 'purchase_return' }, '進貨退貨'));
  const partySelect = el('select', { style: { width: '100%' } });
  const originalSelect = el('select', { style: { width: '100%' } },
    el('option', { value: '' }, '不連結原單'));
  const dateInput = el('input', { type: 'date', value: todayStr(), style: { width: '160px' } });
  const settlementSelect = el('select', { style: { width: '160px' } },
    el('option', { value: 'offset' }, '沖抵未付餘額'),
    el('option', { value: 'refund' }, '退款'),
    el('option', { value: 'pending' }, '待處理'));
  const taxRateInput = taxRateSelect('0.05');
  const reasonInput = el('input', { type: 'text', placeholder: '退貨原因（選填）', style: { width: '100%' } });
  const allowanceNoInput = el('input', { type: 'text', placeholder: '折讓單號（會計開立後回填）', style: { width: '200px' } });
  const allowanceDateInput = el('input', { type: 'date', style: { width: '160px' } });
  const noteInput = el('input', { type: 'text', placeholder: '備註（選填）', style: { width: '100%' } });
  const errorBox = el('div', { class: 'field-error', style: { display: 'none' } });
  const itemsContainer = el('div', { class: 'line-items' });
  const itemsRows = [];

  const totalsDisplay = el('div', { class: 'totals-bar' },
    el('div', { class: 'totals-item' }, el('span', { class: 'totals-label' }, '未稅'),
      el('span', { class: 'totals-value', 'data-k': 't-sub' }, '0.00')),
    el('div', { class: 'totals-item' }, el('span', { class: 'totals-label' }, '稅額'),
      el('span', { class: 'totals-value', 'data-k': 't-tax' }, '0.00')),
    el('div', { class: 'totals-item is-grand' }, el('span', { class: 'totals-label' }, '含稅合計'),
      el('span', { class: 'totals-value', 'data-k': 't-total' }, '0.00')));

  function setTotal(key, value) {
    const node = totalsDisplay.querySelector(`[data-k="${key}"]`);
    if (node) node.textContent = value;
  }

  function updateTotals() {
    try {
      let subtotal = 0;
      for (const row of itemsRows) {
        const qty = Number(row.qty || 0);
        const unitCents = row.unit_price_twd === '' || row.unit_price_twd == null
          ? 0 : parseAmountOrThrow(String(row.unit_price_twd), '單價');
        subtotal += qty > 0 ? lineAmount(qty, unitCents, row.price_unit) : 0;
      }
      const tax = taxOf(subtotal, Number(taxRateInput.value || 0));
      setTotal('t-sub', twdMoney(subtotal));
      setTotal('t-tax', twdMoney(tax));
      setTotal('t-total', twdMoney(subtotal + tax));
    } catch {
      ['t-sub', 't-tax', 't-total'].forEach((k) => setTotal(k, '—'));
    }
  }

  function addItemRow(item = {}) {
    const picker = createProductPicker({
      productType: typeSelect.value === 'purchase_return' ? 'part' : '',
      onSelect: (product) => {
        if (product && Number(product.id) !== Number(rowData.product_id)) {
          rowData.original_unit_price_twd = null;
          rowData.updatePriceHint?.();
        }
        rowData.product_id = product?.id ?? '';
        rowData.product_type = product?.product_type ?? 'part';
        if (product?.price_unit) {
          unitSelect.value = product.price_unit;
          rowData.price_unit = unitSelect.value;
        }
        updateTypeHint(product);
        updateAmount();
      },
    });
    const qtyInput = el('input', { type: 'text', placeholder: '退貨數量' });
    const priceInput = el('input', { type: 'text', placeholder: '未稅單價 (TWD)' });
    const setHint = el('span', { style: { fontSize: '11px', color: 'var(--muted)', display: 'block' } });
    // E5：原單價與異價警示（帶入原單明細時記錄原單價，改價即顯示價差）。
    const priceHint = el('span', { style: { fontSize: '11px', color: 'var(--danger)', display: 'block', fontWeight: '600' } });
    const unitSelect = el('select', { disabled: true, 'aria-label': '單位（依商品類型）' },
      el('option', { value: 'pcs' }, 'pcs（每個）'),
      el('option', { value: 'set' }, 'set（每組）'));
    const amountDisplay = el('span', { class: 'mono line-item-subtotal', style: { fontSize: '13px', textAlign: 'right' } }, '0.00');
    const removeBtn = el('button', {
      type: 'button', class: 'btn btn-danger btn-sm',
      onclick: () => {
        itemsContainer.removeChild(rowEl);
        const idx = itemsRows.indexOf(rowData);
        if (idx >= 0) itemsRows.splice(idx, 1);
        updateTotals();
      },
    }, '刪除');
    const rowEl = el('div', { class: 'line-item-row' },
      lineItemCell('商品', picker.container),
      lineItemCell('退貨數量', qtyInput),
      lineItemCell('未稅單價 (TWD)', priceInput, priceHint),
      lineItemCell('單位', unitSelect, setHint),
      lineItemCell('小計', amountDisplay),
      el('div', { class: 'line-item-actions' }, removeBtn));
    const rowData = {
      product_id: item.product_id || '',
      qty: item.qty ?? '',
      unit_price_twd: item.unit_price_twd != null ? centsToInput(item.unit_price_twd) : '',
      price_unit: item.price_unit || 'pcs',
      product_type: item.product_type || (item.price_unit === 'set' ? 'set' : 'part'),
      picker,
      savedComponents: item.components ?? [],
      updateTypeHint: null,
      original_unit_price_twd: item.original_unit_price_twd ?? item.unit_price_twd ?? null,
      product_name: item.product_name ?? '',
    };
    function updateTypeHint(product = null) {
      if (typeSelect.value === 'purchase_return' && rowData.product_type === 'set') {
        setHint.textContent = 'set 套件不可進貨退貨，請改退組成零件';
        setHint.style.color = 'var(--danger)';
      } else if (rowData.product_type === 'set') {
        const snapshot = rowData.savedComponents?.length
          ? rowData.savedComponents.map((c) => `${c.component_name}×${c.qty_per_set}`).join('、')
          : '';
        setHint.textContent = `退組回補組成：${snapshot || product?.component_summary || '依原單快照'}（數量填組數）`;
        setHint.style.color = 'var(--muted)';
      } else {
        setHint.textContent = '';
      }
    }
    rowData.updateTypeHint = updateTypeHint;
    function updatePriceHint() {
      const original = rowData.original_unit_price_twd;
      if (original == null || priceInput.value === '') { priceHint.textContent = ''; return; }
      try {
        const current = parseAmountOrThrow(priceInput.value, '單價');
        priceHint.textContent = current === Number(original)
          ? ''
          : `⚠ 與原單價 ${twdMoney(original)} 不同（價差 ${twdMoney(current - Number(original))}）`;
      } catch { priceHint.textContent = ''; }
    }
    rowData.updatePriceHint = updatePriceHint;
    function updateAmount() {
      updatePriceHint();
      try {
        const qty = Number(qtyInput.value);
        const unitCents = priceInput.value === '' ? 0 : parseAmountOrThrow(priceInput.value, '單價');
        const amt = qty > 0 ? lineAmount(qty, unitCents, unitSelect.value) : 0;
        amountDisplay.textContent = money(amt);
      } catch {
        amountDisplay.textContent = '—';
      }
      updateTotals();
    }
    rowData.updateAmount = updateAmount;
    qtyInput.addEventListener('input', (e) => { rowData.qty = e.target.value; updateAmount(); });
    priceInput.addEventListener('input', (e) => { rowData.unit_price_twd = e.target.value; updateAmount(); });
    unitSelect.addEventListener('change', (e) => { rowData.price_unit = e.target.value; updateAmount(); });
    if (item.product_id) {
      picker.setProduct({
        id: item.product_id,
        name: item.product_name || `商品 #${item.product_id}`,
        spec: item.product_spec ?? null,
        sku: item.product_sku ?? null,
        price_unit: item.product_price_unit || item.price_unit || 'pcs',
        product_type: item.product_type || (item.price_unit === 'set' ? 'set' : 'part'),
        stock_qty: item.product_stock_qty ?? null,
      });
      rowData.product_id = item.product_id;
    }
    if (item.qty != null) qtyInput.value = item.qty;
    if (rowData.unit_price_twd !== '') priceInput.value = rowData.unit_price_twd;
    unitSelect.value = rowData.price_unit;
    updateTypeHint();
    itemsContainer.appendChild(rowEl);
    itemsRows.push(rowData);
    updateAmount();
    return rowData;
  }

  function partiesForType() {
    return typeSelect.value === 'sales_return' ? customers : suppliers;
  }

  async function loadOriginalDocs() {
    const isSale = typeSelect.value === 'sales_return';
    originalSelect.replaceChildren(el('option', { value: '' }, '不連結原單'));
    if (!partySelect.value) return;
    try {
      const param = isSale ? `customer_id=${partySelect.value}` : `supplier_id=${partySelect.value}`;
      const page = await api.getPage(`/api/${isSale ? 'sales' : 'purchases'}?${param}&page=1&page_size=200`);
      for (const doc of page.rows) {
        const balance = Number(doc.total_twd ?? 0) - Number(doc.paid_amount_twd ?? 0);
        originalSelect.appendChild(el('option', { value: String(doc.id) },
          `${doc.doc_no}（${doc.date}，含稅 ${twdMoney(doc.total_twd)}，未付餘額 ${twdMoney(balance)}）`));
      }
    } catch {
      // 原單清單失敗不阻擋無連結退貨
    }
  }

  function refreshParties() {
    partySelect.replaceChildren(...partiesForType().map((p) => el('option', { value: String(p.id) }, partyOptionLabel(p))));
    taxRateInput.value = typeSelect.value === 'sales_return' ? '0.05' : '0';
    loadOriginalDocs();
  }

  const bringItemsBtn = el('button', {
    type: 'button', class: 'btn btn-ghost btn-sm',
    onclick: async () => {
      if (!originalSelect.value) {
        errorBox.textContent = '請先選擇原單據，再帶入明細。';
        errorBox.style.display = 'block';
        return;
      }
      errorBox.style.display = 'none';
      try {
        const isSale = typeSelect.value === 'sales_return';
        const doc = await api.get(`/api/${isSale ? 'sales' : 'purchases'}/${originalSelect.value}`);
        const header = doc.header ?? doc;
        taxRateInput.value = Number(header.tax_rate) === 0 ? '0' : '0.05';
        itemsContainer.replaceChildren();
        itemsRows.length = 0;
        for (const item of doc.items || []) addItemRow(item);
        if (itemsRows.length === 0) addItemRow();
        updateTotals();
      } catch (err) {
        errorBox.textContent = err.message || '帶入原單明細失敗';
        errorBox.style.display = 'block';
      }
    },
  }, '帶入原單明細');

  let submitting = false;
  // 冪等鍵：表單開啟時產生，失敗重試沿用，防連點/重送重複建退貨單。
  const idempotencyKey = crypto.randomUUID();
  const submitBtn = el('button', { class: 'btn btn-primary', type: 'submit' }, '新增退貨單');
  const formEl = el('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      if (submitting) return;
      errorBox.style.display = 'none';
      const rowCheck = validateReturnRowsForType(typeSelect.value, itemsRows);
      if (!rowCheck.ok) {
        errorBox.textContent = rowCheck.errors.join('；');
        errorBox.style.display = 'block';
        return;
      }
      let payload;
      try {
        payload = {
          type: typeSelect.value,
          party_id: Number(partySelect.value),
          date: dateInput.value,
          original_doc_id: originalSelect.value ? Number(originalSelect.value) : null,
          settlement: settlementSelect.value,
          tax_rate: Number(taxRateInput.value || 0),
          reason: reasonInput.value.trim() || null,
          allowance_no: allowanceNoInput.value.trim() || null,
          allowance_date: allowanceDateInput.value || null,
          note: noteInput.value.trim() || null,
          items: itemsRows.map((row) => ({
            product_id: Number(row.product_id),
            qty: Number(row.qty),
            price_unit: row.price_unit,
            unit_price_twd: parseAmountOrThrow(String(row.unit_price_twd), '單價'),
          })),
        };
      } catch (err) {
        errorBox.textContent = err.message || '金額格式不正確';
        errorBox.style.display = 'block';
        return;
      }
      // E5：異價送出前確認。
      const diffRows = itemsRows.filter((row) => row.original_unit_price_twd != null
        && parseAmountOrThrow(String(row.unit_price_twd), '單價') !== Number(row.original_unit_price_twd));
      if (diffRows.length) {
        const ok = await confirmDialog({
          title: '退貨單價與原單不同',
          message: diffRows.map((row) =>
            `${row.product_name || '商品'}：原單價 ${twdMoney(row.original_unit_price_twd)}，退貨單價 ${twdMoney(parseAmountOrThrow(String(row.unit_price_twd), '單價'))}`).join('\n')
            + '\n確定以異價建立退貨單嗎？',
          confirmText: '仍要建立',
        });
        if (!ok) return;
      }
      submitting = true;
      submitBtn.disabled = true;
      try {
        const created = await api.post('/api/returns', payload, { 'Idempotency-Key': idempotencyKey });
        if (created?.warnings?.length) {
          await alertDialog({ title: '草稿對帳單提示', message: created.warnings.join('\n') });
        }
        if (Number(created.pending_amount_twd) > 0) {
          await alertDialog({
            title: '退貨單已建立',
            message: `${created.doc_no} 已建立；待處理金額 ${twdMoney(created.pending_amount_twd)}（沖抵超出未付餘額或待處理結算），請另行退款或追蹤。`,
          });
        }
        location.hash = '#/returns';
      } catch (err) {
        errorBox.textContent = err.message || '建立退貨單失敗';
        errorBox.style.display = 'block';
        submitting = false;
        submitBtn.disabled = false;
      }
    },
  },
    el('div', { class: 'section-header', style: { marginBottom: '20px' } },
      el('h2', { class: 'section-title', style: { margin: 0 } }, '新增退貨單'),
      el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { location.hash = '#/returns'; } }, '← 返回列表')),
    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '基本資訊'),
      el('div', { class: 'form-row' },
        formGroup('退貨類型', typeSelect),
        formGroup('往來對象', partySelect, { minWidth: '200px' }),
        formGroup('退貨日期', dateInput),
        formGroup('結算方式', settlementSelect),
        formGroup('稅率', taxRateInput)),
      el('div', { class: 'form-row', style: { marginTop: '12px' } },
        formGroup('原單據（沖抵必填）', originalSelect, { minWidth: '320px' }),
        el('div', { class: 'form-group' }, el('label', {}, ' '), bringItemsBtn)),
      el('div', { class: 'form-row', style: { marginTop: '12px' } },
        formGroup('折讓單號', allowanceNoInput),
        formGroup('折讓日期', allowanceDateInput)),
      el('div', { style: { marginTop: '12px' } }, formGroup('退貨原因', reasonInput, { width: '100%' })),
      el('div', { style: { marginTop: '12px' } }, formGroup('備註', noteInput, { width: '100%' }))),
    el('div', { class: 'form-section' },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' } },
        el('h3', { class: 'form-section-title', style: { margin: 0, padding: 0, border: 'none' } }, '退貨明細'),
        ...(canWrite() ? [el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => addItemRow() }, '+ 新增品項')] : [])),
      itemsContainer,
      totalsDisplay),
    errorBox,
    el('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '20px' } },
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { location.hash = '#/returns'; } }, '取消'),
      ...(canWrite() ? [submitBtn] : [])));

  typeSelect.addEventListener('change', () => {
    refreshParties();
    const pickerType = typeSelect.value === 'purchase_return' ? 'part' : '';
    for (const row of itemsRows) {
      row.picker?.setProductType(pickerType);
      row.updateTypeHint?.();
    }
  });
  partySelect.addEventListener('change', loadOriginalDocs);
  taxRateInput.addEventListener('input', updateTotals);
  element.replaceChildren(formEl);
  refreshParties();
  addItemRow();
}

/** 退貨詳情：明細、折讓回填、刪除（管理者）。 */
export async function renderReturnDetail(element, params) {
  element.replaceChildren(el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')));
  let detail;
  try {
    detail = await api.get(`/api/returns/${params.id}`);
  } catch (err) {
    element.replaceChildren(el('div', { class: 'empty-state' },
      el('div', { class: 'empty-state-title' }, '載入失敗'),
      el('div', { class: 'empty-state-desc' }, err.message)));
    return;
  }
  const h = detail.header;
  const errorBox = el('div', { class: 'field-error', style: { display: 'none' } });
  const allowanceNoInput = el('input', { type: 'text', value: h.allowance_no ?? '', placeholder: '折讓單號', style: { width: '200px' } });
  const allowanceDateInput = el('input', { type: 'date', value: h.allowance_date ?? '', style: { width: '160px' } });
  const noteInput = el('input', { type: 'text', value: h.note ?? '', placeholder: '備註', style: { width: '100%' } });

  const infoRows = [
    ['退貨單號', h.doc_no], ['類型', RETURN_TYPE_LABELS[h.type] ?? h.type],
    ['往來對象', h.party_name ?? '—'], ['退貨日期', h.date],
    ['原單號', h.original_doc_no ?? '未連結'],
    ['未稅', h.subtotal_twd == null ? '—' : twdMoney(h.subtotal_twd)],
    ['稅額', h.tax_twd == null ? '—' : twdMoney(h.tax_twd)],
    ['含稅金額', h.total_twd == null ? '—' : twdMoney(h.total_twd)],
    ['結算方式', SETTLEMENT_LABELS[h.settlement] ?? h.settlement],
    ['待處理金額', h.pending_amount_twd == null ? '—' : twdMoney(h.pending_amount_twd)],
    ['退貨原因', h.reason ?? '—'],
  ];

  const saveBtn = el('button', {
    type: 'button', class: 'btn btn-primary',
    onclick: async () => {
      errorBox.style.display = 'none';
      try {
        await api.put(`/api/returns/${params.id}`, {
          expected_updated_at: h.updated_at ?? undefined,
          allowance_no: allowanceNoInput.value.trim() || null,
          allowance_date: allowanceDateInput.value || null,
          note: noteInput.value.trim() || null,
        });
        await renderReturnDetail(element, params);
      } catch (err) {
        errorBox.textContent = err.message || '儲存失敗';
        errorBox.style.display = 'block';
      }
    },
  }, '儲存折讓回填');

  const deleteBtn = el('button', {
    type: 'button', class: 'btn btn-danger',
    onclick: async () => {
      const ok = await confirmDialog({
        title: '刪除退貨單',
        message: `確定要刪除退貨單 ${h.doc_no} 嗎？庫存與沖抵付款紀錄將一併回復（限管理者）。`,
        confirmText: '確認刪除',
        danger: true,
      });
      if (!ok) return;
      errorBox.style.display = 'none';
      try {
        const deleted = await api.del(`/api/returns/${params.id}`);
        if (deleted?.warning) {
          await alertDialog({ title: '刪除退貨單', message: `單據已刪除。\n警示：${deleted.warning}` });
        }
        location.hash = '#/returns';
      } catch (err) {
        errorBox.textContent = err.message || '刪除失敗';
        errorBox.style.display = 'block';
      }
    },
  }, '刪除退貨單');

  element.replaceChildren(...[
    el('div', { class: 'section-header', style: { marginBottom: '20px' } },
      el('h2', { class: 'section-title', style: { margin: 0 } }, `退貨單 ${h.doc_no}`),
      el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { location.hash = '#/returns'; } }, '← 返回列表')),
    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '基本資訊'),
      el('div', { class: 'table-wrap' }, el('table', {},
        el('tbody', {}, ...infoRows.map(([label, value]) => el('tr', {},
          el('td', { style: { fontWeight: '600', width: '160px' } }, label),
          el('td', {}, String(value)))))))),
    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '退貨明細'),
      el('div', { class: 'table-wrap' }, el('table', {},
        el('thead', {}, el('tr', {},
          el('th', {}, '商品'), el('th', { class: 'numeric' }, '數量'),
          el('th', { class: 'numeric' }, '未稅單價'), el('th', { class: 'numeric' }, '原單價'),
          el('th', { class: 'numeric' }, '價差'), el('th', {}, '單位'),
          el('th', {}, '組成快照'),
          el('th', { class: 'numeric' }, '未稅小計'))),
        el('tbody', {}, ...(detail.items || []).map((item) => el('tr', {},
          el('td', {}, item.product_spec ? `${item.product_name}（${item.product_spec}）` : item.product_name),
          el('td', { class: 'numeric' }, String(item.qty)),
          el('td', { class: 'numeric' }, item.unit_price_twd == null ? '—' : twdMoney(item.unit_price_twd)),
          el('td', { class: 'numeric' }, item.original_unit_price_twd == null ? '—' : twdMoney(item.original_unit_price_twd)),
          el('td', { class: 'numeric', style: item.price_diff_twd ? { color: 'var(--danger)', fontWeight: '700' } : {} },
            item.price_diff_twd == null ? '—' : (item.price_diff_twd === 0 ? '無價差' : twdMoney(item.price_diff_twd))),
          el('td', {}, item.price_unit),
          el('td', { style: { fontSize: '12px', color: 'var(--muted)' } },
            item.components?.length
              ? item.components.map((c) => `${c.component_name}×${c.qty_per_set}`).join('、')
              : '—'),
          el('td', { class: 'numeric' }, item.amount_twd == null ? '—' : twdMoney(item.amount_twd)))))))),
    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '折讓單回填（會計開立後）'),
      el('div', { class: 'form-row' },
        formGroup('折讓單號', allowanceNoInput),
        formGroup('折讓日期', allowanceDateInput)),
      el('div', { style: { marginTop: '12px' } }, formGroup('備註', noteInput, { width: '100%' })),
      errorBox,
      el('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' } },
        ...(isAdmin() ? [deleteBtn] : []), ...(canWrite() ? [saveBtn] : []))),
    attachmentSection({ docType: 'return', docId: params.id })].filter(Boolean));
}

export async function render(element, params) {
  if (params?.id === 'new') return renderReturnForm(element);
  if (params?.id) return renderReturnDetail(element, params);
  return renderReturns(element);
}

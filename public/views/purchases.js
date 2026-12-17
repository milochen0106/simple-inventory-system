// 進貨紀錄頁與進貨單表單（spec §8.4；Sprint 3 全台幣化）。
// buildPurchaseTotals 呼叫 shared/domain.mjs 的 lineAmount/taxOf/apportion/unitCostMilliFromTotal，
// 不得自行寫一套金額演算法。金額台幣整數分、到岸單位成本整數毫分（M4）；原幣別備註欄不參與計算。
import { api } from '../lib/api.mjs';
import {
  el, twdMoney, unitCost, lineItemCell, confirmDialog, alertDialog, partyOptionLabel,
} from '../lib/dom.mjs';
import { canWrite } from '../lib/role.mjs';
import {
  lineAmount, taxOf, apportion, parseAmountOrThrow, unitCostMilliFromTotal,
} from '../../shared/domain.mjs';
import { createPager } from '../lib/pager.mjs';
import { createProductPicker } from '../lib/product-picker.mjs';
import { paymentBadge, paymentSection, taxRateSelect } from './_payments.js';
import { attachmentSection } from '../lib/attachments.mjs';
import { openDocPrint } from '../lib/doc-print.mjs';

/** 建立進貨列表 API 查詢字串（純函式）。 */
export function buildPurchaseListQuery({
  q = '',
  from = '',
  to = '',
  date = '',
  supplier_id = '',
  paid = '',
  sort = '',
  dir = '',
  page = '',
  page_size = '',
} = {}) {
  const qs = new URLSearchParams();
  if (q) qs.set('q', q);
  if (from) qs.set('from', from);
  if (to) qs.set('to', to);
  if (date) qs.set('date', date);
  if (supplier_id !== '' && supplier_id != null) qs.set('supplier_id', String(supplier_id));
  if (paid !== '' && paid != null) qs.set('paid', String(paid));
  if (sort) qs.set('sort', sort);
  if (dir) qs.set('dir', dir);
  if (page !== '' && page != null) qs.set('page', String(page));
  if (page_size !== '' && page_size != null) qs.set('page_size', String(page_size));
  return qs.toString();
}

/** 進貨列表列的視覺辨識 class。 */
export function purchaseRowClass() {
  return 'row-purchase';
}

/**
 * 由表單資料算出進貨總金額與各列成本（純函式，可測；全台幣分）。
 * 輸入：{ import_mode, tax_rate, tax_in_cost, customs_duty_twd, freight_twd,
 *         items: [{ qty, price_unit: 'pcs', unit_price_twd }] }
 * 輸出：{ subtotal_twd, tax_twd, total_twd, total_cost_twd, lines }
 *       lines[i] 含 amount_twd 與 landed_unit_cost_milli（每「個」到岸成本，毫分）。
 * 海外模式強制 tax_rate = 0、tax_in_cost = 0（比照後端 D4-2 正規化）。
 * 進貨只能進零件（pcs），金額 = qty × unit_price_twd（lineAmount half-up）。
 */
export function buildPurchaseTotals(form) {
  const { tax_rate: taxRate, tax_in_cost: taxInCost,
    import_mode: importMode, customs_duty_twd: customsDuty, freight_twd: freight, items = [] } = form;
  const isOverseas = importMode === 'overseas';
  const effectiveTaxRate = isOverseas ? 0 : Number(taxRate || 0);
  const includeTaxInCost = !isOverseas && Boolean(taxInCost);

  const lineItems = items.map((item) => ({
    ...item,
    amount_twd: lineAmount(
      Number(item.qty), Number(item.unit_price_twd), item.price_unit,
    ),
  }));

  const subtotalTwd = lineItems.reduce((sum, item) => sum + item.amount_twd, 0);
  const taxTwd = taxOf(subtotalTwd, effectiveTaxRate);
  const totalTwd = subtotalTwd + taxTwd;
  const overheadTwd = Number(customsDuty || 0) + Number(freight || 0) + (includeTaxInCost ? taxTwd : 0);
  const shares = apportion(
    lineItems.map((item) => ({ amountTwd: item.amount_twd })),
    overheadTwd,
  );

  const lines = lineItems.map((item, i) => ({
    ...item,
    landed_unit_cost_milli: Number(item.qty) > 0
      ? unitCostMilliFromTotal(item.amount_twd + shares[i], item.qty)
      : 0,
  }));

  return {
    subtotal_twd: subtotalTwd,
    tax_twd: taxTwd,
    total_twd: totalTwd,
    total_cost_twd: subtotalTwd + overheadTwd,
    lines,
  };
}

/** 到岸單位成本顯示：NT$ 4 位小數；reader（不可寫入角色）一律遮蔽。 */
export function purchaseLandedCostLabel(milli, canViewCost = canWrite()) {
  return canViewCost && Number.isSafeInteger(milli) ? unitCost(milli) : '—';
}

/** 驗證進貨表單，回傳 { ok, errors }。金額欄位一律台幣分。 */
export function validatePurchaseForm(form) {
  const errors = {};

  if (!form.supplier_id) {
    errors.supplier_id = '請選擇供應商';
  }

  if (!form.date) {
    errors.date = '請輸入日期';
  }

  if (form.import_mode != null && form.import_mode !== 'overseas' && form.import_mode !== 'local') {
    errors.import_mode = '進貨模式不正確';
  }

  // 原幣別備註：三欄全填或全空（比照後端 C-3），不影響金額計算。
  const sourceFields = [form.source_currency, form.source_amount, form.source_exchange_rate];
  const filled = sourceFields.filter((v) => v !== '' && v != null).length;
  if (filled > 0 && filled < 3) {
    errors.source_currency = '原幣別備註須三欄全填或全空';
  } else if (filled === 3) {
    if (!/^[A-Z]{3}$/.test(String(form.source_currency))) {
      errors.source_currency = '原幣別須為 3 碼大寫字母（例如 CNY、USD）';
    }
    for (const [key, label] of [['source_amount', '原幣總額'], ['source_exchange_rate', '換算匯率']]) {
      const value = Number(form[key]);
      if (!Number.isFinite(value) || value <= 0) {
        errors[key] = `${label}必須大於 0`;
      }
    }
  }

  if (!Array.isArray(form.items) || form.items.length === 0) {
    errors.items = '至少需要一個品項';
  } else {
    form.items.forEach((item, i) => {
      const prefix = `items[${i}]`;
      if (!item.product_id) {
        errors[`${prefix}.product_id`] = '請選擇商品';
      }
      const qty = Number(item.qty);
      if (!Number.isFinite(qty) || qty <= 0) {
        errors[`${prefix}.qty`] = '數量必須大於 0';
      } else if (!Number.isInteger(qty)) {
        errors[`${prefix}.qty`] = '數量必須是整數（pcs 以個計，不可填小數）';
      }
      const priceTwd = Number(item.unit_price_twd);
      if (!Number.isFinite(priceTwd) || priceTwd < 0) {
        errors[`${prefix}.unit_price_twd`] = '單價不可為負';
      }
      if (item.price_unit !== 'pcs') {
        errors[`${prefix}.price_unit`] = '進貨只能進零件（pcs），set 套件不可進貨';
      }
    });
  }

  return { ok: Object.keys(errors).length === 0, errors };
}

/** 進貨列表視圖。 */
export async function renderPurchases(element, params) {
  const searchInput = el('input', { type: 'search', class: 'search-input', placeholder: '搜尋單號、供應商或備註…' });
  const fromInput = el('input', { type: 'date', style: { width: '150px' } });
  const toInput = el('input', { type: 'date', style: { width: '150px' } });
  const exactDateInput = el('input', { type: 'date', style: { width: '150px' } });
  const supplierSelect = el('select', { style: { minWidth: '160px' } }, el('option', { value: '' }, '全部供應商'));
  const statusSelect = el('select', { style: { minWidth: '130px' } },
    el('option', { value: '' }, '全部狀態'),
    el('option', { value: '0' }, '未付款'),
    el('option', { value: '1' }, '已付款'),
  );
  const sortSelect = el('select', { style: { minWidth: '170px' } },
    el('option', { value: 'date:desc' }, '日期 新→舊'),
    el('option', { value: 'date:asc' }, '日期 舊→新'),
    el('option', { value: 'doc_no:desc' }, '單號 新→舊'),
    el('option', { value: 'doc_no:asc' }, '單號 舊→新'),
    el('option', { value: 'total_cost_twd:desc' }, '金額 高→低'),
    el('option', { value: 'total_cost_twd:asc' }, '金額 低→高'),
    el('option', { value: 'updated_at:desc' }, '更新 新→舊'),
    el('option', { value: 'updated_at:asc' }, '更新 舊→新'),
  );

  const clearBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '清除篩選');

  const toolbar = el('div', { class: 'toolbar' },
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '搜尋'), searchInput),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '起日'), fromInput),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '迄日'), toInput),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '單日'), exactDateInput),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '供應商'), supplierSelect),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '狀態'), statusSelect),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '排序'), sortSelect),
    clearBtn,
    el('div', { class: 'toolbar-spacer' }),
    ...(canWrite() ? [el('button', { class: 'btn btn-primary', onclick: () => { location.hash = '#/purchases/new'; } }, '+ 新增進貨')] : []),
  );

  const tableWrap = el('div', { id: 'purchases-table-wrap' });
  let currentPage = 1;
  const pager = createPager((page) => { currentPage = page; load(); });
  element.replaceChildren(toolbar, tableWrap, pager.element);

  async function loadSuppliers() {
    try {
      const suppliers = await api.get('/api/suppliers?includeInactive=true');
      for (const s of suppliers) {
        supplierSelect.appendChild(el('option', { value: String(s.id) }, partyOptionLabel(s)));
      }
    } catch {
      // 篩選器失敗不阻擋主列表
    }
  }

  async function load() {
    tableWrap.replaceChildren(el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')));
    try {
      const [sort, dir] = sortSelect.value.split(':');
      const q = buildPurchaseListQuery({
        q: searchInput.value.trim(),
        from: fromInput.value,
        to: toInput.value,
        date: exactDateInput.value,
        supplier_id: supplierSelect.value,
        paid: statusSelect.value,
        sort,
        dir,
        page: currentPage,
        page_size: 50,
      });
      const pageResult = await api.getPage(`/api/purchases?${q}`);
      pager.update(pageResult.meta);
      renderTable(pageResult.rows);
    } catch (err) {
      tableWrap.replaceChildren(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '載入失敗'),
          el('div', { class: 'empty-state-desc' }, err.message),
        )
      );
    }
  }

  function renderTable(purchases) {
    if (purchases.length === 0) {
      tableWrap.replaceChildren(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '沒有符合的進貨紀錄'),
          el('div', { class: 'empty-state-desc' }, '調整搜尋條件，或新增一筆進貨。'),
        )
      );
      return;
    }

    const header = el('thead', {},
      el('tr', {},
        el('th', {}, '單號'),
        el('th', {}, '日期'),
        el('th', {}, '到期日'),
        el('th', {}, '供應商'),
        el('th', {}, '模式'),
        el('th', { class: 'numeric' }, '未稅 (TWD)'),
        el('th', { class: 'numeric' }, '稅額 (TWD)'),
        el('th', { class: 'numeric' }, '含稅 (TWD)'),
        el('th', { class: 'numeric' }, '總成本 (TWD)'),
        el('th', {}, '狀態'),
        el('th', {}, '供應商發票'),
        el('th', {}, '操作'),
      )
    );

    const bodyRows = purchases.map((p) => el('tr', { class: purchaseRowClass() },
      el('td', { class: 'mono', style: { fontSize: '13px' } }, p.doc_no),
      el('td', {}, p.date),
      el('td', {}, p.due_date ? `${p.due_date}${p.due_date_estimated ? '（推算）' : ''}` : '—'),
      el('td', { style: { fontWeight: '500' } }, p.supplier_name),
      el('td', {}, p.import_mode === 'local' ? '本土' : '海外'),
      el('td', { class: 'numeric' }, twdMoney(p.subtotal_twd)),
      el('td', { class: 'numeric' }, twdMoney(p.tax_twd)),
      el('td', { class: 'numeric' }, twdMoney(p.total_twd)),
      el('td', { class: 'numeric' }, p.total_cost_twd == null ? '—' : twdMoney(p.total_cost_twd)),
      el('td', {},
        el('span', { class: 'badge badge-purchase', style: { marginRight: '6px' } }, '進貨'),
        paymentBadge(p, 'purchase'),
      ),
      el('td', { class: 'mono', style: { fontSize: '13px' } }, p.supplier_invoice_no ?? '未登錄'),
      el('td', {},
        el('button', { class: 'btn btn-ghost btn-sm', onclick: () => { location.hash = `#/purchases/${p.id}`; } }, '詳情'),
      )
    ));

    tableWrap.replaceChildren(
      el('div', { class: 'table-wrap' },
        el('table', {}, header, el('tbody', {}, ...bodyRows))
      )
    );
  }

  let searchTimer = null;
  const reloadFromFirstPage = () => { currentPage = 1; load(); };
  searchInput.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(reloadFromFirstPage, 150); });
  fromInput.addEventListener('change', reloadFromFirstPage);
  toInput.addEventListener('change', reloadFromFirstPage);
  exactDateInput.addEventListener('change', reloadFromFirstPage);
  supplierSelect.addEventListener('change', reloadFromFirstPage);
  statusSelect.addEventListener('change', reloadFromFirstPage);
  sortSelect.addEventListener('change', reloadFromFirstPage);
  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    fromInput.value = '';
    toInput.value = '';
    exactDateInput.value = '';
    supplierSelect.value = '';
    statusSelect.value = '';
    sortSelect.value = 'date:desc';
    reloadFromFirstPage();
  });

  await loadSuppliers();
  await load();
}

/** 進貨單表單視圖（新增/編輯）。 */
export async function renderPurchaseForm(element, params) {
  const isNew = !params?.id || params.id === 'new';
  let loadedUpdatedAt = null; // B-15 樂觀鎖版本
  element.replaceChildren(
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…'))
  );

  // 載入供應商與預設設定（商品改搜尋選取，不全載入，D6）
  let suppliers = [];
  let settings = {};
  let isAdmin = false;
  try {
    [suppliers, settings] = await Promise.all([
      api.get('/api/suppliers'),
      api.get('/api/settings').catch(() => ({})),
    ]);
    isAdmin = (await api.get('/api/auth/me').catch(() => null))?.user?.role === 'admin';
  } catch (err) {
    element.replaceChildren(
      el('div', { class: 'empty-state' },
        el('div', { class: 'empty-state-title' }, '載入失敗'),
        el('div', { class: 'empty-state-desc' }, err.message),
      )
    );
    return;
  }

  function centsToInput(cents) {
    if (cents == null) return '';
    return (Number(cents) / 100).toFixed(2).replace(/\.?0+$/, '');
  }

  const _now = new Date();
  const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;

  const supplierSelect = el('select', { required: true, 'aria-label': '選擇供應商' },
    el('option', { value: '' }, '請選擇供應商'),
    ...suppliers.map((s) => el('option', { value: s.id }, partyOptionLabel(s))),
  );
  const dateInput = el('input', { type: 'date', value: isNew ? today : '', style: { width: '160px' } });
  const dueDateInput = el('input', { type: 'date', 'aria-label': '到期日', style: { width: '160px' } });
  const dueHint = el('span', { style: { fontSize: '11px', color: 'var(--muted)', display: 'block' } },
    isNew ? '留空依供應商付款條件自動推算' : '到期日快照，可逐單修改（留稽核）');

  // 海外進口 / 本土進貨 模式切換
  const importModeSelect = el('select', { style: { width: '150px' } },
    el('option', { value: 'overseas' }, '海外進口'),
    el('option', { value: 'local' }, '本土進貨'),
  );
  importModeSelect.value = 'overseas';

  // 付款方式
  const paymentMethodSelect = el('select', { style: { width: '150px' } },
    el('option', { value: '月結' }, '月結'),
    el('option', { value: '現付' }, '現付'),
    el('option', { value: '__custom__' }, '自訂…'),
  );
  const paymentCustomInput = el('input', { type: 'text', value: '', placeholder: '例如：週結、貨到付款', style: { width: '150px', display: 'none', marginTop: '6px' } });

  const taxRateInput = taxRateSelect(isNew ? (settings.default_tax_rate || '0.05') : '0.05');
  const taxInCostCheckbox = el('input', { type: 'checkbox' });
  const taxInCostControl = el('div', { style: { display: 'inline-flex' } }, checkLabel(taxInCostCheckbox, '稅額計入成本'));
  const customsDutyInput = el('input', { type: 'text', value: isNew ? '0' : '', placeholder: '0', style: { width: '130px' } });
  const freightInput = el('input', { type: 'text', value: isNew ? '0' : '', placeholder: '0', style: { width: '130px' } });
  // 原幣別備註（選填，不影響金額計算）：三欄全填或全空。
  const sourceCurrencyInput = el('input', { type: 'text', placeholder: '例如 CNY / USD', maxlength: '3', style: { width: '130px', textTransform: 'uppercase' } });
  const sourceAmountInput = el('input', { type: 'text', placeholder: '原幣總額', style: { width: '140px' } });
  const sourceRateInput = el('input', { type: 'text', placeholder: '例如 4.35', style: { width: '130px' } });
  const noteInput = el('input', { type: 'text', placeholder: '備註（選填）', style: { width: '100%' } });
  const supplierInvoiceNoInput = el('input', { type: 'text', placeholder: '例：AB12345678', style: { width: '180px' } });
  const supplierInvoiceDateInput = el('input', { type: 'date', style: { width: '160px' } });
  const errorBox = el('div', { class: 'field-error', style: { display: 'none' } });

  /** 阻止 Enter 鍵觸發表單提交，只執行計算。 */
  function blockEnterSubmit(inputEl, onEnter = () => updateTotals()) {
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        onEnter();
      }
    });
  }

  // 表單頭部輸入框：按 Enter 只重新計算，不提交表單
  blockEnterSubmit(sourceCurrencyInput, () => updateTotals());
  blockEnterSubmit(sourceAmountInput, () => updateTotals());
  blockEnterSubmit(sourceRateInput, () => updateTotals());
  blockEnterSubmit(taxRateInput, () => {
    for (const r of itemsRows) r.updateAmount?.();
    updateTotals();
  });
  blockEnterSubmit(customsDutyInput, () => updateTotals());
  blockEnterSubmit(freightInput, () => updateTotals());

  // 進口模式切換邏輯（管稅務處理，不涉及幣別；單價一律台幣輸入）：
  //   海外進口：顯示關稅；隱藏稅率、稅額計入成本（後端強制 tax_rate=0、tax_in_cost=0）
  //   本土進貨：顯示稅率、稅額計入成本；隱藏關稅（送出時關稅送 0）
  function applyImportMode() {
    const isOverseas = importModeSelect.value === 'overseas';

    const taxRow = taxRateInput.closest('.form-group');
    if (taxRow) taxRow.style.display = isOverseas ? 'none' : 'flex';

    const dutyRow = customsDutyInput.closest('.form-group');
    if (dutyRow) dutyRow.style.display = isOverseas ? 'flex' : 'none';

    taxInCostControl.style.display = isOverseas ? 'none' : 'inline-flex';

    applyTotalsVisibility();
    updateTotals();
  }

  importModeSelect.addEventListener('change', applyImportMode);
  paymentMethodSelect.addEventListener('change', () => {
    paymentCustomInput.style.display = paymentMethodSelect.value === '__custom__' ? 'block' : 'none';
  });

  const itemsContainer = el('div', { class: 'line-items' });
  const itemsRows = [];

  function addItemRow(item = {}) {
    const picker = createProductPicker({
      productType: 'part',
      onSelect: (product) => {
        rowData.product_id = product?.id ?? '';
        unitSelect.value = 'pcs';
        rowData.price_unit = 'pcs';
        updateAmount();
      },
    });
    const productContainer = picker.container;
    const qtyInput = el('input', { type: 'text', placeholder: '數量（個）' });
    const priceInput = el('input', { type: 'text', placeholder: '單價 (TWD)' });
    const setHint = el('span', { style: { fontSize: '11px', color: 'var(--muted)', lineHeight: '1.5' } }, '');
    const unitSelect = el('select', { disabled: true, 'aria-label': '單位（進貨固定 pcs）' },
      el('option', { value: 'pcs' }, 'pcs（每個）')
    );
    const landedCostDisplay = el('span', {
      class: 'mono purchase-landed-cost',
      style: { fontSize: '13px', textAlign: 'right' },
      'aria-label': '到岸單位成本',
    }, purchaseLandedCostLabel(item.landed_unit_cost_milli));
    const amountDisplay = el('span', { class: 'mono line-item-subtotal', style: { fontSize: '13px', textAlign: 'right' } }, '0.00');
    const removeBtn = el('button', {
      type: 'button',
      class: 'btn btn-danger btn-sm',
      onclick: () => {
        itemsContainer.removeChild(rowEl);
        const idx = itemsRows.indexOf(rowData);
        if (idx >= 0) itemsRows.splice(idx, 1);
        updateTotals();
      },
    }, '刪除');

    const rowEl = el('div', { class: 'line-item-row purchase-line-item-row' },
      lineItemCell('商品', productContainer),
      lineItemCell('數量', qtyInput),
      lineItemCell('單價 (TWD)', priceInput),
      lineItemCell('提示', setHint),
      lineItemCell('單位', unitSelect),
      lineItemCell('到岸單位成本 (TWD/個)', landedCostDisplay),
      lineItemCell('小計 (TWD)', amountDisplay),
      el('div', { class: 'line-item-actions' }, removeBtn),
    );

    const rowData = {
      product_id: item.product_id || '',
      qty: item.qty || '',
      unit_price_twd: item.unit_price_twd != null ? centsToInput(item.unit_price_twd) : '',
      price_unit: 'pcs',
      priceInput,
      landedCostDisplay,
    };

    function selectedProduct() {
      return picker.getProduct();
    }

    function refreshUnitsPerSet() {
      setHint.textContent = '進貨只進零件，數量填個數';
      setHint.style.color = 'var(--muted)';
    }

    if (item.product_id) {
      picker.setProduct({
        id: item.product_id,
        name: item.product_name || `商品 #${item.product_id}`,
        spec: item.product_spec ?? null,
        sku: item.product_sku ?? null,
        price_unit: 'pcs', product_type: 'part',
        stock_qty: item.product_stock_qty ?? null,
      });
      rowData.product_id = item.product_id;
    }
    if (item.qty != null) qtyInput.value = item.qty;
    if (rowData.unit_price_twd !== '') priceInput.value = rowData.unit_price_twd;
    unitSelect.value = 'pcs';
    rowData.price_unit = unitSelect.value;
    refreshUnitsPerSet();

    function updateAmount() {
      refreshUnitsPerSet();
      try {
        const qty = Number(qtyInput.value);
        let amtTwd = 0;
        if (qty > 0 && priceInput.value !== '') {
          const priceCents = parseAmountOrThrow(priceInput.value, '單價');
          amtTwd = lineAmount(qty, priceCents, 'pcs');
          amountDisplay.textContent = twdMoney(amtTwd);
        } else {
          amountDisplay.textContent = '0.00';
        }
        rowData.amount_twd = amtTwd;
      } catch {
        amountDisplay.textContent = '—';
        rowData.amount_twd = 0;
      }
      updateTotals();
    }
    rowData.updateAmount = updateAmount;

    qtyInput.addEventListener('input', (e) => { rowData.qty = e.target.value; updateAmount(); });
    blockEnterSubmit(qtyInput, () => { updateAmount(); updateTotals(); });
    priceInput.addEventListener('input', (e) => { rowData.unit_price_twd = e.target.value; updateAmount(); });
    blockEnterSubmit(priceInput, () => { updateAmount(); updateTotals(); });
    unitSelect.addEventListener('change', (e) => { rowData.price_unit = e.target.value; updateAmount(); });
    blockEnterSubmit(unitSelect, () => { updateAmount(); updateTotals(); });

    updateAmount();
    itemsContainer.appendChild(rowEl);
    itemsRows.push(rowData);
    return rowData;
  }

  // 總計（全台幣）：海外模式隱藏稅額/含稅（稅率強制 0），本土模式全顯示。
  const totalsItemSub = el('div', { class: 'totals-item' }, el('span', { class: 'totals-label' }, '未稅 (TWD)'), el('span', { class: 'totals-value', 'data-k': 't-sub' }, '0.00'));
  const totalsItemTax = el('div', { class: 'totals-item' }, el('span', { class: 'totals-label' }, '稅額 (TWD)'), el('span', { class: 'totals-value', 'data-k': 't-tax' }, '0.00'));
  const totalsItemTotal = el('div', { class: 'totals-item is-grand' }, el('span', { class: 'totals-label' }, '含稅 (TWD)'), el('span', { class: 'totals-value', 'data-k': 't-total' }, '0.00'));
  const totalsItemCost = el('div', { class: 'totals-item is-grand' }, el('span', { class: 'totals-label' }, '總成本 (TWD)'), el('span', { class: 'totals-value', 'data-k': 't-cost' }, '0.00'));

  const totalsDisplay = el('div', { class: 'totals-bar' },
    totalsItemSub,
    totalsItemTax,
    totalsItemTotal,
    totalsItemCost,
  );

  function setTotal(id, val) {
    const eln = totalsDisplay.querySelector(`[data-k="${id}"]`);
    if (eln) eln.textContent = val;
  }

  function applyTotalsVisibility() {
    const isOverseas = importModeSelect.value === 'overseas';
    totalsItemTax.style.display = isOverseas ? 'none' : '';
    totalsItemTotal.style.display = isOverseas ? 'none' : '';
  }

  function updateTotals() {
    try {
      applyTotalsVisibility();
      const isOverseas = importModeSelect.value === 'overseas';
      const t = buildPurchaseTotals({
        import_mode: importModeSelect.value,
        tax_rate: isOverseas ? 0 : Number(taxRateInput.value || 0),
        tax_in_cost: isOverseas ? 0 : (taxInCostCheckbox.checked ? 1 : 0),
        customs_duty_twd: isOverseas && customsDutyInput.value !== ''
          ? parseAmountOrThrow(customsDutyInput.value, '關稅') : 0,
        freight_twd: freightInput.value === '' ? 0 : parseAmountOrThrow(freightInput.value, '運費'),
        items: itemsRows.map((it) => ({
          qty: Number(it.qty || 0),
          price_unit: it.price_unit,
          unit_price_twd: it.unit_price_twd === '' ? 0 : parseAmountOrThrow(String(it.unit_price_twd), '單價'),
        })),
      });
      setTotal('t-sub', twdMoney(t.subtotal_twd));
      setTotal('t-tax', twdMoney(t.tax_twd));
      setTotal('t-total', twdMoney(t.total_twd));
      setTotal('t-cost', twdMoney(t.total_cost_twd));
      itemsRows.forEach((row, i) => {
        if (row.landedCostDisplay) {
          row.landedCostDisplay.textContent = Number(row.qty) > 0
            ? purchaseLandedCostLabel(t.lines[i]?.landed_unit_cost_milli)
            : '—';
        }
      });
    } catch {
      ['t-sub', 't-tax', 't-total', 't-cost'].forEach((k) => setTotal(k, '—'));
      itemsRows.forEach((row) => {
        if (row.landedCostDisplay) row.landedCostDisplay.textContent = '—';
      });
    }
  }

  // 稅率/費用變更時重新計算總計。
  const refreshAll = () => {
    for (const r of itemsRows) r.updateAmount?.();
    updateTotals();
  };
  taxRateInput.addEventListener('input', refreshAll);
  taxRateInput.addEventListener('change', refreshAll);
  taxInCostCheckbox.addEventListener('change', refreshAll);
  customsDutyInput.addEventListener('input', refreshAll);
  customsDutyInput.addEventListener('change', refreshAll);
  freightInput.addEventListener('input', refreshAll);
  freightInput.addEventListener('change', refreshAll);

  const deleteBtn = !isNew && isAdmin ? el('button', {
    type: 'button',
    class: 'btn btn-danger',
    onclick: async () => {
      const ok = await confirmDialog({
        title: '刪除進貨單',
        message: '確定要刪除此進貨單嗎？（若批次已售出將無法刪除）',
        confirmText: '確認刪除',
        danger: true,
      });
      if (!ok) return;
      errorBox.style.display = 'none';
      try {
        const deleted = await api.del(`/api/purchases/${params.id}`);
        if (deleted?.warning) {
          await alertDialog({ title: '刪除進貨單', message: `單據已刪除。\n警示：${deleted.warning}` });
        }
        location.hash = '#/purchases';
      } catch (err) {
        errorBox.textContent = err.message || '刪除失敗';
        errorBox.style.display = 'block';
      }
    },
  }, '刪除') : null;

  // D8：每次開啟表單一把冪等鍵，失敗重試沿用，防連點／重送建重複單。
  const idempotencyKey = crypto.randomUUID();
  let submitting = false;
  const submitBtn = el('button', { class: 'btn btn-primary', type: 'submit' },
    isNew ? '新增進貨單' : '儲存變更');
  const formEl = el('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      if (submitting) return;
      errorBox.style.display = 'none';
      let formData;
      try {
        const isOverseas = importModeSelect.value === 'overseas';
        const sourceCurrency = sourceCurrencyInput.value.trim().toUpperCase();
        const sourceAmount = sourceAmountInput.value.trim();
        const sourceRate = sourceRateInput.value.trim();
        const hasSourceNote = Boolean(sourceCurrency || sourceAmount || sourceRate);
        formData = {
          supplier_id: Number(supplierSelect.value),
          date: dateInput.value,
          due_date: dueDateInput.value || (isNew ? undefined : ''),
          import_mode: importModeSelect.value,
          tax_rate: isOverseas ? 0 : Number(taxRateInput.value || 0),
          tax_in_cost: isOverseas ? 0 : (taxInCostCheckbox.checked ? 1 : 0),
          customs_duty_twd: isOverseas && customsDutyInput.value !== ''
            ? parseAmountOrThrow(customsDutyInput.value, '關稅') : 0,
          freight_twd: freightInput.value === '' ? 0 : parseAmountOrThrow(freightInput.value, '運費'),
          source_currency: hasSourceNote ? sourceCurrency : null,
          source_amount: hasSourceNote ? sourceAmount : null,
          source_exchange_rate: hasSourceNote ? sourceRate : null,
          supplier_invoice_no: supplierInvoiceNoInput.value.trim() || null,
          supplier_invoice_date: supplierInvoiceDateInput.value || null,
          note: noteInput.value.trim(),
          ...(!isNew && loadedUpdatedAt ? { expected_updated_at: loadedUpdatedAt } : {}),
          items: itemsRows.map((it) => ({
            product_id: Number(it.product_id),
            qty: Number(it.qty),
            price_unit: it.price_unit,
            unit_price_twd: it.unit_price_twd === '' ? 0 : parseAmountOrThrow(String(it.unit_price_twd), '單價'),
          })),
        };
      } catch (err) {
        errorBox.textContent = err.message || '金額格式不正確';
        errorBox.style.display = 'block';
        return;
      }

      const validation = validatePurchaseForm(formData);
      if (!validation.ok) {
        errorBox.textContent = '表單有誤：' + Object.values(validation.errors).join('；');
        errorBox.style.display = 'block';
        return;
      }

      submitting = true;
      submitBtn.disabled = true;
      try {
        const saved = isNew
          ? await api.post('/api/purchases', formData, { 'Idempotency-Key': idempotencyKey })
          : await api.put(`/api/purchases/${params.id}`, formData);
        if (saved?.warnings?.length) {
          await alertDialog({ title: '草稿對帳單提示', message: saved.warnings.join('\n') });
        }
        location.hash = '#/purchases';
      } catch (err) {
        errorBox.textContent = err.message || '儲存失敗';
        errorBox.style.display = 'block';
        submitting = false;
        submitBtn.disabled = false;
      }
    },
  },
    el('div', { class: 'section-header', style: { marginBottom: '20px' } },
      el('h2', { class: 'section-title', style: { margin: 0 } }, isNew ? '新增進貨單' : '編輯進貨單'),
      el('span', { class: 'badge badge-purchase' }, '進貨'),
      // F5：進貨單列印含進價，reader 不顯示（後端亦 403）。
      ...(!isNew && canWrite() ? [el('button', {
        type: 'button', class: 'btn btn-ghost', style: { marginLeft: 'auto' },
        onclick: () => openDocPrint('purchase', params.id),
      }, '列印進貨單')] : []),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '交易對象'),
      el('div', { class: 'form-row' },
        formGroup('供應商', supplierSelect, { minWidth: '200px' }),
        formGroup('日期', dateInput),
        formGroup('到期日', el('div', {}, dueDateInput, dueHint)),
      ),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '金額與費用（選填）'),
      el('div', { class: 'form-row' },
        formGroup('進貨模式', importModeSelect),
        formGroup('付款方式', el('div', {}, paymentMethodSelect, paymentCustomInput)),
        formGroup('稅率', taxRateInput),
        formGroup('關稅 (TWD)', customsDutyInput),
        formGroup('運費 (TWD)', freightInput),
      ),
      el('div', { style: { display: 'flex', gap: '24px', marginTop: '16px', flexWrap: 'wrap' } },
        taxInCostControl,
      ),
      el('div', { class: 'form-row', style: { marginTop: '16px' } },
        formGroup('供應商發票號碼', supplierInvoiceNoInput),
        formGroup('供應商發票日期', supplierInvoiceDateInput),
      ),
      el('div', { style: { marginTop: '16px' } },
        formGroup('備註', noteInput, { width: '100%' }),
      ),
      el('div', { style: { marginTop: '16px' } },
        el('div', { style: { fontSize: '13px', color: 'var(--ink-soft)', marginBottom: '8px' } },
          '原幣別備註（選填，不影響金額計算）'),
        el('div', { class: 'form-row' },
          formGroup('原幣別', sourceCurrencyInput),
          formGroup('原幣總額', sourceAmountInput),
          formGroup('換算匯率', sourceRateInput),
        ),
        el('div', { style: { fontSize: '11px', color: 'var(--muted)', marginTop: '6px' } },
          '僅供對照原始報價；三欄須全填或全空，進貨金額一律以台幣單價計算。'),
      ),
    ),

    el('div', { class: 'form-section' },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', gap: '12px', flexWrap: 'wrap' } },
        el('h3', { class: 'form-section-title', style: { margin: 0, padding: 0, border: 'none' } }, '進貨明細（單價台幣）'),
        ...(canWrite() ? [el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => addItemRow() }, '+ 新增品項')] : []),
      ),
      el('div', { class: 'line-item-header purchase-line-item-header' },
        el('span', {}, '商品'),
        el('span', {}, '數量（個）'),
        el('span', {}, '單價 (TWD)'),
        el('span', { style: { fontSize: '12px', color: 'var(--muted)' } }, '換算提示'),
        el('span', {}, '單位'),
        el('span', { style: { textAlign: 'right' } }, '到岸單位成本 (TWD/個)'),
        el('span', { style: { textAlign: 'right' } }, '小計 (TWD)'),
        el('span', {}, ''),
      ),
      itemsContainer,
      totalsDisplay,
    ),

    errorBox,
    el('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '20px' } },
      deleteBtn,
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { location.hash = '#/purchases'; } }, '取消'),
      ...(canWrite() ? [submitBtn] : []),
    ),
  );

  element.replaceChildren(formEl, ...(!isNew ? [
    paymentSection({ docType: 'purchase', docId: params.id, kind: 'purchase' }),
    attachmentSection({ docType: 'purchase', docId: params.id }),
  ].filter(Boolean) : []));

  if (itemsRows.length === 0) addItemRow();
  applyImportMode();

  if (!isNew) {
    try {
      const purchase = await api.get(`/api/purchases/${params.id}`);
      const h = purchase.header || purchase;
      loadedUpdatedAt = h.updated_at ?? null;
      supplierSelect.value = h.supplier_id;
      dateInput.value = h.date;
      dueDateInput.value = h.due_date || '';
      if (h.due_date_estimated) dueHint.textContent = '此到期日為遷移推算值，可逐單修改（留稽核）';
      importModeSelect.value = h.import_mode === 'local' ? 'local' : 'overseas';
      taxRateInput.value = Number(h.tax_rate) === 0 ? '0' : '0.05';
      taxInCostCheckbox.checked = h.tax_in_cost === 1;
      customsDutyInput.value = centsToInput(h.customs_duty_twd);
      freightInput.value = centsToInput(h.freight_twd);
      sourceCurrencyInput.value = h.source_currency || '';
      sourceAmountInput.value = h.source_amount || '';
      sourceRateInput.value = h.source_exchange_rate || '';
      supplierInvoiceNoInput.value = h.supplier_invoice_no || '';
      supplierInvoiceDateInput.value = h.supplier_invoice_date || '';
      noteInput.value = h.note || '';

      itemsContainer.replaceChildren();
      itemsRows.length = 0;
      for (const item of purchase.items || []) {
        addItemRow(item);
      }
      applyImportMode();
      updateTotals();
    } catch (err) {
      errorBox.textContent = `載入進貨單失敗：${err.message}`;
      errorBox.style.display = 'block';
    }
  }
}

function formGroup(label, control, style = {}) {
  return el('div', { class: 'form-group', style }, el('label', {}, label), control);
}

function checkLabel(input, label) {
  return el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '14px', color: 'var(--ink-soft)' } }, input, label);
}


export async function render(element, params) {
  if (params?.id === 'new') {
    return renderPurchaseForm(element, { ...params, id: null });
  }
  if (params?.id) {
    return renderPurchaseForm(element, params);
  }
  return renderPurchases(element, params);
}

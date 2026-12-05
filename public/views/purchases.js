// 進貨紀錄頁與進貨單表單（spec §8.4）。
// buildPurchaseTotals 呼叫 shared/domain.mjs 的 lineAmount/taxOf/apportion/roundHalfUp，
// 不得自行寫一套金額演算法。
import { api } from '../lib/api.mjs';
import { el, money, mount, twdMoney } from '../lib/dom.mjs';
import {
  lineAmount, taxOf, apportion, roundHalfUp, parseAmountOrThrow, fmtTwdMoney,
} from '../../shared/domain.mjs';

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
  return qs.toString();
}

/** 進貨列表列的視覺辨識 class。 */
export function purchaseRowClass() {
  return 'row-purchase';
}

/** 由表單資料算出進貨總金額與各列成本（純函式，可測）。 */
export function buildPurchaseTotals(form) {
  const { exchange_rate: exchangeRate, tax_rate: taxRate, tax_in_cost: taxInCost,
    import_mode: importMode, customs_duty_twd: customsDuty, freight_twd: freight, items = [], } = form;

  const lineItems = items.map((item) => {
    const amountCny = lineAmount(Number(item.qty), Number(item.unit_price_cny), item.price_unit);
    return {
      ...item,
      amount_cny: amountCny,
    };
  });

  const subtotalCny = lineItems.reduce((sum, item) => sum + item.amount_cny, 0);
  const taxCny = taxOf(subtotalCny, taxRate);
  const totalCny = subtotalCny + taxCny;

  const includeTaxInCost = importMode !== 'overseas' && taxInCost;
  const taxTwd = includeTaxInCost ? roundHalfUp(taxCny * exchangeRate) : 0;
  const overheadTwd = Number(customsDuty) + Number(freight) + taxTwd;
  const shares = apportion(
    lineItems.map((item) => ({ amountCny: item.amount_cny })),
    overheadTwd,
  );

  const lines = lineItems.map((item, i) => {
    const landedUnitCost = roundHalfUp(
      (item.amount_cny * exchangeRate + shares[i]) / Number(item.qty),
    );
    return {
      ...item,
      amount_cny: item.amount_cny,
      landed_unit_cost_twd: landedUnitCost,
    };
  });

  const goodsTwd = lineItems.reduce(
    (sum, item) => sum + roundHalfUp(item.amount_cny * exchangeRate),
    0,
  );
  const totalCostTwd = goodsTwd + overheadTwd;

  return {
    subtotal_cny: subtotalCny,
    tax_cny: taxCny,
    total_cny: totalCny,
    total_cost_twd: totalCostTwd,
    lines,
  };
}

/** 驗證進貨表單，回傳 { ok, errors }。 */
export function validatePurchaseForm(form) {
  const errors = {};

  if (!form.supplier_id) {
    errors.supplier_id = '請選擇供應商';
  }

  if (!form.date) {
    errors.date = '請輸入日期';
  }

  const exchangeRate = Number(form.exchange_rate);
  if (form.exchange_rate !== '' && form.exchange_rate != null && (!Number.isFinite(exchangeRate) || exchangeRate <= 0)) {
    errors.exchange_rate = '匯率必須大於 0';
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
      }
      const priceCny = Number(item.unit_price_cny);
      const priceTwd = Number(item.unit_price_twd);
      if (!Number.isFinite(priceCny) || priceCny < 0) {
        if (!Number.isFinite(priceTwd) || priceTwd < 0) {
          errors[`${prefix}.unit_price_cny`] = '單價不可為負';
        }
      }
      if (!item.price_unit || (item.price_unit !== 'pcs' && item.price_unit !== 'set')) {
        errors[`${prefix}.price_unit`] = '計價單位不正確';
      }
    });
  }

  return { ok: Object.keys(errors).length === 0, errors };
}

/** 進貨列表視圖。 */
export async function renderPurchases(element, params) {
  const searchInput = el('input', { type: 'search', class: 'search-input', placeholder: '搜尋單號、供應商或備註…', style: { width: '220px' } });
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
    el('button', { class: 'btn btn-primary', onclick: () => { location.hash = '#/purchases/new'; } }, '+ 新增進貨'),
  );

  const tableWrap = el('div', { id: 'purchases-table-wrap' });
  element.replaceChildren(toolbar, tableWrap);

  async function loadSuppliers() {
    try {
      const suppliers = await api.get('/api/suppliers?includeInactive=true');
      for (const s of suppliers) {
        supplierSelect.appendChild(el('option', { value: String(s.id) }, s.name));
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
      });
      const purchases = await api.get(`/api/purchases${q ? `?${q}` : ''}`);
      renderTable(purchases);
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
        el('th', {}, '供應商'),
        el('th', { class: 'numeric' }, '匯率'),
        el('th', { class: 'numeric' }, '未稅 (CNY)'),
        el('th', { class: 'numeric' }, '稅額 (CNY)'),
        el('th', { class: 'numeric' }, '含稅 (CNY)'),
        el('th', { class: 'numeric' }, '總成本 (TWD)'),
        el('th', {}, '狀態'),
        el('th', {}, '操作'),
      )
    );

    const bodyRows = purchases.map((p) => el('tr', { class: purchaseRowClass() },
      el('td', { class: 'mono', style: { fontSize: '13px' } }, p.doc_no),
      el('td', {}, p.date),
      el('td', { style: { fontWeight: '500' } }, p.supplier_name),
      el('td', { class: 'numeric' }, p.exchange_rate?.toFixed(2) ?? '—'),
      el('td', { class: 'numeric' }, money(p.subtotal_cny)),
      el('td', { class: 'numeric' }, money(p.tax_cny)),
      el('td', { class: 'numeric' }, money(p.total_cny)),
      el('td', { class: 'numeric' }, twdMoney(p.total_cost_twd)),
      el('td', {},
        el('span', { class: 'badge badge-purchase', style: { marginRight: '6px' } }, '進貨'),
        el('span', { class: p.paid ? 'badge badge-ok' : 'badge badge-warn' }, p.paid ? '已付款' : '未付款'),
      ),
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
  searchInput.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(load, 150); });
  fromInput.addEventListener('change', load);
  toInput.addEventListener('change', load);
  exactDateInput.addEventListener('change', load);
  supplierSelect.addEventListener('change', load);
  statusSelect.addEventListener('change', load);
  sortSelect.addEventListener('change', load);
  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    fromInput.value = '';
    toInput.value = '';
    exactDateInput.value = '';
    supplierSelect.value = '';
    statusSelect.value = '';
    sortSelect.value = 'date:desc';
    load();
  });

  await loadSuppliers();
  await load();
}

/** 進貨單表單視圖（新增/編輯）。 */
export async function renderPurchaseForm(element, params) {
  const isNew = !params?.id || params.id === 'new';
  element.replaceChildren(
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…'))
  );

  // 載入供應商、商品與預設設定
  let suppliers = [];
  let products = [];
  let settings = {};
  try {
    [suppliers, products, settings] = await Promise.all([
      api.get('/api/suppliers'),
      api.get('/api/products'),
      api.get('/api/settings').catch(() => ({})),
    ]);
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
    ...suppliers.map((s) => el('option', { value: s.id }, s.name)),
  );
  const dateInput = el('input', { type: 'date', value: isNew ? today : '', style: { width: '160px' } });

  // 海外進口 / 本土進貨 模式切換
  const importModeSelect = el('select', { style: { width: '150px' } },
    el('option', { value: 'overseas' }, '海外進口'),
    el('option', { value: 'local' }, '本土進貨'),
  );
  importModeSelect.value = 'overseas';
  let lastOverseasCurrency = 'CNY';

  // 付款方式
  const paymentMethodSelect = el('select', { style: { width: '150px' } },
    el('option', { value: '月結' }, '月結'),
    el('option', { value: '現付' }, '現付'),
    el('option', { value: '__custom__' }, '自訂…'),
  );
  const paymentCustomInput = el('input', { type: 'text', value: '', placeholder: '例如：週結、貨到付款', style: { width: '150px', display: 'none', marginTop: '6px' } });

  const exchangeRateInput = el('input', { type: 'text', value: isNew ? (settings.default_exchange_rate || '') : '', placeholder: '例如 4.35', style: { width: '130px' } });
  const taxRateInput = el('input', { type: 'text', value: isNew ? (settings.default_tax_rate || '0.05') : '0.05', placeholder: '0.05', style: { width: '110px' } });
  const taxInCostCheckbox = el('input', { type: 'checkbox' });
  const taxInCostControl = el('div', { style: { display: 'inline-flex' } }, checkLabel(taxInCostCheckbox, '稅額計入成本'));
  const paidCheckbox = el('input', { type: 'checkbox' });
  const customsDutyInput = el('input', { type: 'text', value: isNew ? '0' : '', placeholder: '0', style: { width: '130px' } });
  const freightInput = el('input', { type: 'text', value: isNew ? '0' : '', placeholder: '0', style: { width: '130px' } });
  const currencySelect = el('select', { style: { width: '120px' } },
    el('option', { value: 'CNY' }, '幣別：CNY'),
    el('option', { value: 'TWD' }, '幣別：TWD'),
  );
  const currencyHint = el('span', { style: { fontSize: '11px', color: 'var(--muted)', marginLeft: '6px' } }, 'CNY 為進貨結算幣別，TWD 為直接以台幣輸入單價。');
  const noteInput = el('input', { type: 'text', placeholder: '備註（選填）', style: { width: '100%' } });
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
  blockEnterSubmit(exchangeRateInput, () => {
    for (const r of itemsRows) r.updateAmount?.();
    updateTotals();
  });
  blockEnterSubmit(taxRateInput, () => {
    for (const r of itemsRows) r.updateAmount?.();
    updateTotals();
  });
  blockEnterSubmit(customsDutyInput, () => updateTotals());
  blockEnterSubmit(freightInput, () => updateTotals());

  // 進口模式切換邏輯：
  //   海外進口：顯示匯率、關稅；隱藏稅率、稅額計入成本；幣別可切換 CNY/TWD
  //   本土進貨：隱藏匯率、關稅；顯示稅率、稅額計入成本；幣別強制 TWD
  //   海外進口時不顯示未稅/稅額/含稅（不涉及本地稅率），只顯示總成本
  function applyImportMode() {
    const isOverseas = importModeSelect.value === 'overseas';
    if (!isOverseas && currencySelect.value !== 'TWD') lastOverseasCurrency = currencySelect.value;

    // 匯率：海外進口顯示，本土進貨隱藏（都是 TWD，不需要匯率）
    const rateRow = exchangeRateInput.closest('.form-group');
    if (rateRow) rateRow.style.display = isOverseas ? 'flex' : 'none';

    // 稅率：海外進口隱藏，本土進貨顯示
    const taxRow = taxRateInput.closest('.form-group');
    if (taxRow) taxRow.style.display = isOverseas ? 'none' : 'flex';

    // 關稅：海外進口顯示，本土進貨隱藏
    const dutyRow = customsDutyInput.closest('.form-group');
    if (dutyRow) dutyRow.style.display = isOverseas ? 'flex' : 'none';

    // 稅額計入成本：只有本土進貨才有意義
    taxInCostControl.style.display = isOverseas ? 'none' : 'inline-flex';

    // 本土進貨時強制幣別為 TWD 並禁用幣別選單；海外進口啟用
    currencySelect.disabled = !isOverseas;
    if (!isOverseas) {
      currencySelect.value = 'TWD';
    } else {
      currencySelect.value = lastOverseasCurrency;
    }

    // 重新計算所有明細行（幣別可能已變更，匯率/稅率/關稅顯示狀態也可能改變）
    itemsRows.forEach((r) => r.updateAmount?.());
    updateCurrencyLabels();
    applyTotalsVisibility();
    updateTotals();
  }

  function updateCurrencyLabels() {
    const isTwd = currencySelect.value === 'TWD';
    priceLabelSpan.textContent = isTwd ? '單價 (TWD)' : '單價 (CNY)';
    subTotalLabelSpan.textContent = isTwd ? '小計 (TWD)' : '小計 (CNY)';
  }

  importModeSelect.addEventListener('change', () => {
    if (importModeSelect.value === 'overseas') currencySelect.value = lastOverseasCurrency;
    applyImportMode();
    for (const row of itemsRows) {
      const value = currencySelect.value === 'TWD' ? row.unit_price_twd : row.unit_price_cny;
      if (value !== '') row.priceInput.value = value;
      row.updateAmount?.();
    }
  });
  paymentMethodSelect.addEventListener('change', () => {
    paymentCustomInput.style.display = paymentMethodSelect.value === '__custom__' ? 'block' : 'none';
  });

  const itemsContainer = el('div', { class: 'line-items' });
  const itemsRows = [];

  async function applyLastRate() {
    if (!isNew || !supplierSelect.value) return;
    try {
      const res = await api.get(`/api/suppliers/last-rate?supplier_id=${supplierSelect.value}`);
      if (res && res.rate) {
        exchangeRateInput.value = String(res.rate);
        updateTotals();
      }
    } catch {
      // 忽略查詢失敗
    }
  }
  supplierSelect.addEventListener('change', applyLastRate);

  // 可動態更新的標籤（依幣別變動）
  const priceLabelSpan = el('span', {}, '單價 (CNY)');
  const subTotalLabelSpan = el('span', { style: { textAlign: 'right' } }, '小計 (CNY)');

  function addItemRow(item = {}) {
    const { container: productContainer, select: productSelect, setValue: setProductValue } = createSearchableSelect(
      '',
      ...products.map((p) => el('option', { value: p.id, 'data-unit': p.price_unit || 'pcs' }, `${p.name}${p.spec ? `（${p.spec}）` : ''}`))
    );
    productContainer.style.width = '100%';
    const qtyInput = el('input', { type: 'text', placeholder: '數量' });
    const priceInput = el('input', { type: 'text', placeholder: '單價 (CNY)', style: { width: '120px' } });
    const twdAmountDisplay = el('span', { class: 'mono line-item-twd-amount', style: { fontSize: '12px', textAlign: 'right', color: 'var(--muted)' } }, '');
    const unitSelect = el('select', {},
      el('option', { value: 'pcs' }, 'pcs（每個）'),
      el('option', { value: 'set' }, 'set（每組）')
    );
    const amountDisplay = el('span', { class: 'mono', style: { fontSize: '13px', textAlign: 'right' } }, '0.00');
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
      productContainer, qtyInput, priceInput, twdAmountDisplay, unitSelect, amountDisplay, removeBtn,
    );

    const rowData = {
      product_id: item.product_id || '',
      qty: item.qty || '',
      unit_price_cny: item.unit_price_cny != null ? centsToInput(item.unit_price_cny) : '',
      unit_price_twd: item.unit_price_twd != null ? centsToInput(item.unit_price_twd) : '',
      price_unit: item.price_unit || 'pcs',
      priceInput,
    };

    if (item.product_id) {
      productSelect.value = item.product_id;
    } else if (products.length > 0) {
      rowData.product_id = productSelect.value;
      rowData.price_unit = products[0].price_unit || 'pcs';
    }
    if (item.qty != null) qtyInput.value = item.qty;
    if (currencySelect.value === 'TWD') {
      if (rowData.unit_price_twd !== '') priceInput.value = rowData.unit_price_twd;
      priceInput.placeholder = '單價 (TWD)';
    } else {
      if (rowData.unit_price_cny !== '') priceInput.value = rowData.unit_price_cny;
      priceInput.placeholder = '單價 (CNY)';
    }
    unitSelect.value = item.price_unit || rowData.price_unit || 'pcs';

    function updateAmount() {
      try {
        const qty = Number(qtyInput.value);
        const currency = currencySelect.value;
        let amtCny = 0;
        let amtTwd = 0;
        if (qty > 0 && priceInput.value !== '') {
          const priceCents = parseAmountOrThrow(priceInput.value, '單價');
          if (currency === 'TWD') {
            // Input is TWD, convert to CNY for storage
            const rate = Number(exchangeRateInput.value || 1);
            amtTwd = lineAmount(qty, priceCents, unitSelect.value);
            amtCny = rate > 0 ? roundHalfUp(amtTwd / rate) : 0;
            rowData.unit_price_twd = priceInput.value;
            // 單價 CNY 分 = 單價 TWD 分 / 匯率（單價，非總金額）
            const unitPriceCny = rate > 0 ? roundHalfUp(priceCents / rate) : 0;
            rowData.unit_price_cny = centsToInput(unitPriceCny);
            // TWD 幣別：金額欄位顯示 TWD
            amountDisplay.textContent = twdMoney(amtTwd);
            twdAmountDisplay.textContent = amtCny > 0 ? `≈ ${money(amtCny)}` : '';
          } else {
            // Input is CNY
            amtCny = lineAmount(qty, priceCents, unitSelect.value);
            const rate = Number(exchangeRateInput.value || 1);
            amtTwd = rate > 0 ? roundHalfUp(amtCny * rate) : 0;
            rowData.unit_price_cny = priceInput.value;
            // 單價 TWD 分 = 單價 CNY 分 × 匯率（單價，非總金額）
            const unitPriceTwd = rate > 0 ? roundHalfUp(priceCents * rate) : 0;
            rowData.unit_price_twd = centsToInput(unitPriceTwd);
            // CNY 幣別：金額欄位顯示 CNY
            amountDisplay.textContent = money(amtCny);
            twdAmountDisplay.textContent = amtTwd > 0 ? `≈ ${twdMoney(amtTwd)}` : '';
          }
        }
        rowData.amount_cny = amtCny;
        rowData.amount_twd = amtTwd;
      } catch {
        amountDisplay.textContent = '—';
        twdAmountDisplay.textContent = '';
      }
      updateTotals();
    }

    // refreshAll() 透過每列資料呼叫此函式，讓匯率變更立即更新明細顯示。
    rowData.updateAmount = updateAmount;

    productSelect.addEventListener('change', () => {
      rowData.product_id = productSelect.value;
      const opt = productSelect.options[productSelect.selectedIndex];
      if (opt?.dataset?.unit) {
        unitSelect.value = opt.dataset.unit;
        rowData.price_unit = unitSelect.value;
      }
      updateAmount();
    });
    qtyInput.addEventListener('input', (e) => { rowData.qty = e.target.value; updateAmount(); });
    blockEnterSubmit(qtyInput, () => { updateAmount(); updateTotals(); });
    priceInput.addEventListener('input', (e) => {
      const val = e.target.value;
      if (currencySelect.value === 'TWD') rowData.unit_price_twd = val;
      else rowData.unit_price_cny = val;
      updateAmount();
    });
    blockEnterSubmit(priceInput, () => { updateAmount(); updateTotals(); });
    unitSelect.addEventListener('change', (e) => { rowData.price_unit = e.target.value; updateAmount(); });
    blockEnterSubmit(unitSelect, () => { updateAmount(); updateTotals(); });

    updateAmount();
    itemsContainer.appendChild(rowEl);
    itemsRows.push(rowData);
    return rowData;
  }

  // 動態標籤（依幣別變動）
  const subLabelSpan = el('span', { class: 'totals-label' }, '未稅 (CNY)');
  const taxLabelSpan = el('span', { class: 'totals-label' }, '稅額 (CNY)');
  const totalLabelSpan = el('span', { class: 'totals-label' }, '含稅 (CNY)');
  const subTwdLabelSpan = el('span', { class: 'totals-label' }, '≈ 未稅 (TWD)');
  const totalTwdLabelSpan = el('span', { class: 'totals-label' }, '≈ 含稅 (TWD)');

  // 各 totals-item 獨立包裝，以便依進貨模式顯示/隱藏
  const totalsItemCnySub = el('div', { class: 'totals-item' }, subLabelSpan, el('span', { class: 'totals-value', 'data-k': 't-sub' }, '0.00'));
  const totalsItemCnyTax = el('div', { class: 'totals-item' }, taxLabelSpan, el('span', { class: 'totals-value', 'data-k': 't-tax' }, '0.00'));
  const totalsItemCnyTotal = el('div', { class: 'totals-item is-grand' }, totalLabelSpan, el('span', { class: 'totals-value', 'data-k': 't-total' }, '0.00'));
  const totalsItemTwdSub = el('div', { class: 'totals-item' }, subTwdLabelSpan, el('span', { class: 'totals-value', 'data-k': 't-sub-twd' }, '0.00'));
  const totalsItemTwdTotal = el('div', { class: 'totals-item' }, totalTwdLabelSpan, el('span', { class: 'totals-value', 'data-k': 't-total-twd' }, '0.00'));
  const totalsItemCost = el('div', { class: 'totals-item is-grand' }, el('span', { class: 'totals-label' }, '總成本 (TWD)'), el('span', { class: 'totals-value', 'data-k': 't-cost' }, '0.00'));

  const totalsDisplay = el('div', { class: 'totals-bar' },
    totalsItemCnySub,
    totalsItemCnyTax,
    totalsItemCnyTotal,
    totalsItemTwdSub,
    totalsItemTwdTotal,
    totalsItemCost,
  );

  function setTotal(id, val) {
    const eln = totalsDisplay.querySelector(`[data-k="${id}"]`);
    if (eln) eln.textContent = val;
  }

  // 根據進貨模式顯示/隱藏 totals-item
  function applyTotalsVisibility() {
    const isOverseas = importModeSelect.value === 'overseas';
    if (isOverseas) {
      // 海外進口：僅顯示總成本 (TWD)，不顯示任何未稅/稅額/含稅欄位
      totalsItemCnySub.style.display = 'none';
      totalsItemCnyTax.style.display = 'none';
      totalsItemCnyTotal.style.display = 'none';
      totalsItemTwdSub.style.display = 'none';
      totalsItemTwdTotal.style.display = 'none';
      totalsItemCost.style.display = '';
    } else {
      // 本土進貨：顯示台幣未稅、稅額與總額，不顯示任何匯率換算欄位
      totalsItemCnySub.style.display = '';
      totalsItemCnyTax.style.display = '';
      totalsItemCnyTotal.style.display = '';
      totalsItemTwdSub.style.display = 'none';
      totalsItemTwdTotal.style.display = 'none';
      totalsItemCost.style.display = '';
    }
    for (const row of itemsRows) {
      const approx = row.priceInput?.closest('.line-item-row')?.querySelector('.line-item-twd-amount');
      if (approx) approx.hidden = !isOverseas;
    }
    const approxHeader = itemsContainer.parentElement?.querySelector('.line-item-twd-header');
    if (approxHeader) approxHeader.hidden = !isOverseas;
  }

  function updateTotals() {
    try {
      const rate = Number(exchangeRateInput.value || 1);
      const isTwd = currencySelect.value === 'TWD';

      // 動態更新標籤文字
      if (isTwd) {
        subLabelSpan.textContent = '未稅 (TWD)';
        taxLabelSpan.textContent = '稅額 (TWD)';
        totalLabelSpan.textContent = '含稅 (TWD)';
        subTwdLabelSpan.textContent = '≈ 未稅 (CNY)';
        totalTwdLabelSpan.textContent = '≈ 含稅 (CNY)';
      } else {
        subLabelSpan.textContent = '未稅 (CNY)';
        taxLabelSpan.textContent = '稅額 (CNY)';
        totalLabelSpan.textContent = '含稅 (CNY)';
        subTwdLabelSpan.textContent = '≈ 未稅 (TWD)';
        totalTwdLabelSpan.textContent = '≈ 含稅 (TWD)';
      }

      // 每次重新計算時都重新套用進貨模式的顯示/隱藏
      applyTotalsVisibility();

      // 根據幣別準備 items：確保 unit_price_cny 是正確的「單價 CNY 分」
      //   CNY 幣別：直接使用 rowData.unit_price_cny（已是 CNY 分單價）
      //   TWD 幣別：從 rowData.unit_price_twd 換算回 CNY 單價（避免 buildPurchaseTotals 重複乘數量）
      const formItems = itemsRows.map((it) => {
        let unitPriceCny;
        if (isTwd) {
          // TWD 單價轉 CNY 單價：單價 TWD 分 / 匯率 = 單價 CNY 分
          const priceTwd = it.unit_price_twd === '' ? 0 : parseAmountOrThrow(String(it.unit_price_twd), '單價');
          unitPriceCny = rate > 0 ? roundHalfUp(priceTwd / rate) : 0;
        } else {
          unitPriceCny = it.unit_price_cny === '' ? 0 : parseAmountOrThrow(String(it.unit_price_cny), '單價');
        }
        return {
          ...it,
          qty: Number(it.qty || 0),
          unit_price_cny: unitPriceCny,
        };
      });
      const form = {
        exchange_rate: rate > 0 ? rate : 1,
        tax_rate: Number(taxRateInput.value || 0),
        tax_in_cost: taxInCostCheckbox.checked ? 1 : 0,
        import_mode: importModeSelect.value,
        customs_duty_twd: customsDutyInput.value === '' ? 0 : parseAmountOrThrow(customsDutyInput.value, '關稅'),
        freight_twd: freightInput.value === '' ? 0 : parseAmountOrThrow(freightInput.value, '運費'),
        items: formItems,
      };
      const t = buildPurchaseTotals(form);

      if (isTwd) {
        // TWD 幣別：直接顯示 TWD 金額，CNY 作為約略換算
        setTotal('t-sub', twdMoney(roundHalfUp(t.subtotal_cny * rate)));
        setTotal('t-tax', twdMoney(roundHalfUp(t.tax_cny * rate)));
        setTotal('t-total', twdMoney(roundHalfUp(t.total_cny * rate)));
        setTotal('t-sub-twd', money(t.subtotal_cny));
        setTotal('t-total-twd', money(t.total_cny));
      } else {
        // CNY 幣別：顯示 CNY 金額與約略 TWD
        setTotal('t-sub', money(t.subtotal_cny));
        setTotal('t-tax', money(t.tax_cny));
        setTotal('t-total', money(t.total_cny));
        setTotal('t-sub-twd', twdMoney(roundHalfUp(t.subtotal_cny * rate)));
        setTotal('t-total-twd', twdMoney(roundHalfUp(t.total_cny * rate)));
      }
      setTotal('t-cost', twdMoney(t.total_cost_twd));
    } catch {
      ['t-sub', 't-tax', 't-total', 't-sub-twd', 't-total-twd', 't-cost'].forEach((k) => setTotal(k, '—'));
    }
  }

  // 匯率變更時重新計算所有明細行 + 總計
  const refreshAll = () => {
    for (const r of itemsRows) r.updateAmount?.();
    updateTotals();
  };
  exchangeRateInput.addEventListener('input', refreshAll);
  exchangeRateInput.addEventListener('change', refreshAll);
  // 稅率改變時也重新計算明細行（含稅/未稅切換）
  taxRateInput.addEventListener('input', refreshAll);
  taxRateInput.addEventListener('change', refreshAll);
  taxInCostCheckbox.addEventListener('change', refreshAll);
  customsDutyInput.addEventListener('input', refreshAll);
  customsDutyInput.addEventListener('change', refreshAll);
  freightInput.addEventListener('input', refreshAll);
  freightInput.addEventListener('change', refreshAll);
  currencySelect.addEventListener('change', () => {
    itemsRows.forEach((r) => {
      if (r.priceInput) {
        const isTwd = currencySelect.value === 'TWD';
        const converted = isTwd ? r.unit_price_twd : r.unit_price_cny;
        if (converted !== undefined && converted !== '') r.priceInput.value = converted;
        r.priceInput.placeholder = isTwd ? '單價 (TWD)' : '單價 (CNY)';
      }
      r.updateAmount?.();
    });
    updateCurrencyLabels();
    updateTotals();
  });

  const deleteBtn = !isNew ? el('button', {
    type: 'button',
    class: 'btn btn-danger',
    onclick: async () => {
      if (!confirm('確定要刪除此進貨單嗎？（若批次已售出將無法刪除）')) return;
      errorBox.style.display = 'none';
      try {
        await api.del(`/api/purchases/${params.id}`);
        location.hash = '#/purchases';
      } catch (err) {
        errorBox.textContent = err.message || '刪除失敗';
        errorBox.style.display = 'block';
      }
    },
  }, '刪除') : null;

  const formEl = el('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      errorBox.style.display = 'none';
      let formData;
      try {
        const rate = Number(exchangeRateInput.value || settings.default_exchange_rate || 1);
        if (!rate || rate <= 0) throw new Error('匯率必須大於 0');
        formData = {
          supplier_id: Number(supplierSelect.value),
          date: dateInput.value,
          exchange_rate: rate,
          tax_rate: Number(taxRateInput.value || 0),
          tax_in_cost: importModeSelect.value === 'overseas' ? 0 : (taxInCostCheckbox.checked ? 1 : 0),
          paid: paidCheckbox.checked ? 1 : 0,
          customs_duty_twd: customsDutyInput.value === '' ? 0 : parseAmountOrThrow(customsDutyInput.value, '關稅'),
          freight_twd: freightInput.value === '' ? 0 : parseAmountOrThrow(freightInput.value, '運費'),
          currency: currencySelect.value,
          note: noteInput.value.trim(),
          items: itemsRows.map((it) => {
            if (currencySelect.value === 'TWD') {
              const twdPrice = it.unit_price_twd === '' ? 0 : parseAmountOrThrow(String(it.unit_price_twd), '單價');
              const cnyPrice = rate > 0 ? roundHalfUp(twdPrice / rate) : 0;
              return {
                product_id: Number(it.product_id),
                qty: Number(it.qty),
                price_unit: it.price_unit,
                unit_price_cny: cnyPrice,
              };
            }
            return {
              product_id: Number(it.product_id),
              qty: Number(it.qty),
              price_unit: it.price_unit,
              unit_price_cny: it.unit_price_cny === '' ? 0 : parseAmountOrThrow(String(it.unit_price_cny), '單價'),
            };
          }),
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

      try {
        if (isNew) {
          await api.post('/api/purchases', formData);
        } else {
          await api.put(`/api/purchases/${params.id}`, formData);
        }
        location.hash = '#/purchases';
      } catch (err) {
        errorBox.textContent = err.message || '儲存失敗';
        errorBox.style.display = 'block';
      }
    },
  },
    el('div', { class: 'section-header', style: { marginBottom: '20px' } },
      el('h2', { class: 'section-title', style: { margin: 0 } }, isNew ? '新增進貨單' : '編輯進貨單'),
      el('span', { class: 'badge badge-purchase' }, '進貨'),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '交易對象'),
      el('div', { class: 'form-row' },
        formGroup('供應商', supplierSelect, { minWidth: '200px' }),
        formGroup('日期', dateInput),
      ),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '金額與費用（選填）'),
      el('div', { class: 'form-row' },
        formGroup('進貨模式', importModeSelect),
        formGroup('付款方式', el('div', {}, paymentMethodSelect, paymentCustomInput)),
        formGroup('匯率', exchangeRateInput),
        formGroup('稅率', taxRateInput),
        formGroup('關稅 (TWD)', customsDutyInput),
        formGroup('運費 (TWD)', freightInput),
      ),
      el('div', { style: { display: 'flex', gap: '24px', marginTop: '16px', flexWrap: 'wrap' } },
        taxInCostControl,
        checkLabel(paidCheckbox, '已付款'),
      ),
      el('div', { style: { marginTop: '16px' } },
        formGroup('備註', noteInput, { width: '100%' }),
      ),
    ),

    el('div', { class: 'form-section' },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', gap: '12px', flexWrap: 'wrap' } },
        el('h3', { class: 'form-section-title', style: { margin: 0, padding: 0, border: 'none' } }, '幣別與進貨明細'),
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
          el('span', { style: { fontSize: '13px', color: 'var(--ink-soft)' } }, '明細幣別：'),
          currencySelect,
          currencyHint,
        ),
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => addItemRow() }, '+ 新增品項'),
      ),
      el('div', { class: 'line-item-header purchase-line-item-header' },
        el('span', {}, '商品'),
        el('span', {}, '數量'),
        priceLabelSpan,
        el('span', { class: 'line-item-twd-header', style: { fontSize: '12px', color: 'var(--muted)' } }, '≈ TWD'),
        el('span', {}, '單位'),
        subTotalLabelSpan,
        el('span', {}, ''),
      ),
      itemsContainer,
      totalsDisplay,
    ),

    errorBox,
    el('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '20px' } },
      deleteBtn,
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { location.hash = '#/purchases'; } }, '取消'),
      el('button', { class: 'btn btn-primary', type: 'submit' }, isNew ? '新增進貨單' : '儲存變更'),
    ),
  );

  element.replaceChildren(formEl);

  if (itemsRows.length === 0) addItemRow();
  applyImportMode();
  if (isNew) await applyLastRate();

  if (!isNew) {
    try {
      const purchase = await api.get(`/api/purchases/${params.id}`);
      const h = purchase.header || purchase;
      supplierSelect.value = h.supplier_id;
      dateInput.value = h.date;
      exchangeRateInput.value = h.exchange_rate;
      taxRateInput.value = h.tax_rate;
      taxInCostCheckbox.checked = h.tax_in_cost === 1;
      paidCheckbox.checked = h.paid === 1;
      customsDutyInput.value = centsToInput(h.customs_duty_twd);
      freightInput.value = centsToInput(h.freight_twd);
      noteInput.value = h.note || '';
      currencySelect.value = h.currency || 'CNY';

      itemsContainer.replaceChildren();
      itemsRows.length = 0;
      for (const item of purchase.items || []) {
        const rate = Number(h.exchange_rate || 1);
        const itemWithTwd = {
          ...item,
          unit_price_twd: item.unit_price_cny != null ? centsToInput(roundHalfUp(Number(item.unit_price_cny) * rate)) : '',
        };
        addItemRow(itemWithTwd);
      }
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

function totalItem(label, value, key, grand = false) {
  return el('div', { class: `totals-item ${grand ? 'is-grand' : ''}`.trim() },
    el('span', { class: 'totals-label' }, label),
    el('span', { class: 'totals-value', 'data-k': key }, value),
  );
}

/** 可搜尋的下拉選單：container 內含搜尋輸入框與 select，輸入時過濾選項。 */
function createSearchableSelect(placeholder, ...options) {
  const container = el('div', { style: { position: 'relative', display: 'flex', flexDirection: 'column', gap: '4px' } });
  const searchInput = el('input', {
    type: 'search',
    placeholder: placeholder || '搜尋…',
    style: {
      padding: '7px 8px',
      fontSize: '13px',
      border: '1px solid var(--border)',
      borderRadius: 'var(--radius)',
      background: '#ffffff',
      width: '100%',
    },
  });
  const select = el('select', { style: { display: 'none' } }, ...options);
  container.appendChild(searchInput);
  container.appendChild(select);

  let allOptions = Array.from(select.options);

  function filter() {
    const q = searchInput.value.toLowerCase().trim();
    for (const opt of allOptions) {
      const match = q === '' || opt.textContent.toLowerCase().includes(q);
      opt.style.display = match ? '' : 'none';
    }
    // 若目前選中的 option 被隱藏，自動選第一個可見選項
    if (select.selectedIndex >= 0) {
      const cur = allOptions[select.selectedIndex];
      if (cur.style.display === 'none') {
        const firstVisible = allOptions.find((o) => o.style.display !== 'none');
        if (firstVisible) select.value = firstVisible.value;
      }
    }
  }

  searchInput.addEventListener('input', filter);

  // 點選搜尋框時顯示 select（作為下拉使用），失焦時隱藏
  searchInput.addEventListener('focus', () => {
    select.style.display = 'block';
    select.style.position = 'absolute';
    select.style.top = '100%';
    select.style.left = '0';
    select.style.right = '0';
    select.style.zIndex = '50';
    select.style.maxHeight = '240px';
    select.style.overflowY = 'auto';
    select.style.border = '1px solid var(--border)';
    select.style.borderTop = 'none';
    select.style.borderRadius = `0 0 var(--radius) var(--radius)`;
    select.style.background = '#ffffff';
    filter();
  });

  searchInput.addEventListener('blur', (e) => {
    // 延遲隱藏，給使用者時間點選選項
    setTimeout(() => {
      if (!select.matches(':focus')) select.style.display = 'none';
    }, 150);
  });

  select.addEventListener('change', () => {
    searchInput.value = select.options[select.selectedIndex]?.textContent || '';
    select.style.display = 'none';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });

  function setValue(value) {
    select.value = value;
    searchInput.value = select.options[select.selectedIndex]?.textContent || '';
  }

  return { container, select, setValue };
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

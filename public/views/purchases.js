// 進貨紀錄頁與進貨單表單（spec §8.4）。
// buildPurchaseTotalls 呼叫 shared/domain.mjs 的 lineAmount/taxOf/apportion/roundHalfUp，
// 不得自行寫一套金額演算法。
import { api } from '../lib/api.mjs';
import { el, money, mount } from '../lib/dom.mjs';
import {
  lineAmount, taxOf, apportion, roundHalfUp, parseAmountOrThrow,
} from '../../shared/domain.mjs';

/** 由表單資料算出進貨總金額與各列成本（純函式，可測）。 */
export function buildPurchaseTotals(form) {
  const {
    exchange_rate: exchangeRate,
    tax_rate: taxRate,
    tax_in_cost: taxInCost,
    customs_duty_twd: customsDuty,
    freight_twd: freight,
    items = [],
  } = form;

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

  const taxTwd = taxInCost ? roundHalfUp(taxCny * exchangeRate) : 0;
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
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) {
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
      const price = Number(item.unit_price_cny);
      if (!Number.isFinite(price) || price < 0) {
        errors[`${prefix}.unit_price_cny`] = '單價不可為負';
      }
      if (!item.price_unit || !['pcs', '100pcs'].includes(item.price_unit)) {
        errors[`${prefix}.price_unit`] = '計價單位不正確';
      }
    });
  }

  return { ok: Object.keys(errors).length === 0, errors };
}

/** 進貨列表視圖。 */
export async function renderPurchases(element, params) {
  const searchInput = el('input', {
    placeholder: '搜尋單號／供應商／備註',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '260px' },
  });

  const toolbar = el('div', {
    style: { display: 'flex', gap: '12px', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap' },
  },
    el('span', { style: { fontSize: '14px', color: '#6b6b6b' } }, '搜尋：'),
    searchInput,
    el('button', {
      class: 'btn btn-primary',
      onclick: () => { location.hash = '#/purchases/new'; },
    }, '+ 新增進貨'),
  );

  const tableWrap = el('div', { id: 'purchases-table-wrap' });

  element.replaceChildren(
    el('h2', {}, '進貨紀錄'),
    toolbar,
    tableWrap,
  );

  let purchases = [];

  async function load() {
    try {
      purchases = await api.get('/api/purchases');
      renderTable(purchases);
    } catch (err) {
      tableWrap.replaceChildren(
        el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入失敗：${err.message}`)
      );
    }
  }

  function renderTable(purchases) {
    let filtered = purchases.filter((p) => {
      const q = searchInput.value.toLowerCase();
      if (!q) return true;
      return String(p.doc_no ?? '').toLowerCase().includes(q)
        || String(p.supplier_name ?? '').toLowerCase().includes(q)
        || String(p.note ?? '').toLowerCase().includes(q);
    });

    const header = el('thead', {},
      el('tr', {},
        el('th', {}, '單號'),
        el('th', {}, '日期'),
        el('th', {}, '供應商'),
        el('th', { class: 'numeric' }, '匯率'),
        el('th', { class: 'numeric' }, '未稅(CNY)'),
        el('th', { class: 'numeric' }, '稅額(CNY)'),
        el('th', { class: 'numeric' }, '含稅(CNY)'),
        el('th', { class: 'numeric' }, '總成本(TWD)'),
        el('th', {}, '狀態'),
        el('th', {}, '操作'),
      )
    );

    const bodyRows = filtered.map((p) => el('tr', {},
      el('td', {}, p.doc_no),
      el('td', {}, p.date),
      el('td', {}, p.supplier_name),
      el('td', { class: 'numeric' }, p.exchange_rate?.toFixed(2) ?? '—'),
      el('td', { class: 'numeric' }, money(p.subtotal_cny)),
      el('td', { class: 'numeric' }, money(p.tax_cny)),
      el('td', { class: 'numeric' }, money(p.total_cny)),
      el('td', { class: 'numeric' }, money(p.total_cost_twd)),
      el('td', {}, p.paid ? '已付款' : '未付款'),
      el('td', {},
        el('button', { class: 'btn btn-ghost', onclick: () => { location.hash = `#/purchases/${p.id}`; } }, '詳情'),
      )
    ));

    const tbody = el('tbody', {}, ...bodyRows);
    tableWrap.replaceChildren(el('table', {}, header, tbody));
  }

  searchInput.addEventListener('input', () => renderTable(purchases));

  await load();
}

/** 進貨單表單視圖（新增/編輯）。 */
export async function renderPurchaseForm(element, params) {
  const isNew = !params?.id || params.id === 'new';
  element.replaceChildren(
    el('h2', {}, isNew ? '新增進貨' : '編輯進貨'),
    el('div', { id: 'purchase-form-wrap' }, '載入中…'),
  );

  const wrap = document.getElementById('purchase-form-wrap');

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
    wrap.replaceChildren(
      el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入資料失敗：${err.message}`)
    );
    return;
  }

  function centsToInput(cents) {
    if (cents == null) return '';
    return (Number(cents) / 100).toFixed(2).replace(/\.?0+$/, '');
  }

  const _now = new Date();
  const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;

  const supplierSelect = el('select', {
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '100%' },
  }, ...suppliers.map((s) => el('option', { value: s.id }, s.name)));

  const dateInput = el('input', {
    type: 'date',
    value: isNew ? today : '',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '140px' },
  });

  const exchangeRateInput = el('input', {
    type: 'text',
    value: isNew ? (settings.default_exchange_rate || '') : '',
    placeholder: '匯率（如 4.35）',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '130px' },
  });

  const taxRateInput = el('input', {
    type: 'text',
    value: isNew ? (settings.default_tax_rate || '0.05') : '0.05',
    placeholder: '稅率（如 0.05）',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '120px' },
  });

  const taxInCostCheckbox = el('input', { type: 'checkbox' });
  const paidCheckbox = el('input', { type: 'checkbox' });
  const customsDutyInput = el('input', { type: 'text', value: isNew ? '0' : '', placeholder: '關稅（TWD 元）', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '140px' } });
  const freightInput = el('input', { type: 'text', value: isNew ? '0' : '', placeholder: '運費（TWD 元）', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '140px' } });
  const noteInput = el('input', { type: 'text', placeholder: '備註（選填）', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '100%' } });
  const errorBox = el('div', { class: 'field-error', style: { display: 'none', fontSize: '14px' } });

  // 明細列表
  const itemsContainer = el('div', { style: { marginTop: '16px' } });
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

  function addItemRow(item = {}) {
    const productSelect = el('select', { style: { padding: '4px 8px', fontSize: '13px', width: '200px' } });
    const qtyInput = el('input', { type: 'text', placeholder: '數量', style: { padding: '4px 8px', fontSize: '13px', width: '100px' } });
    const priceInput = el('input', { type: 'text', placeholder: '單價（CNY 元）', style: { padding: '4px 8px', fontSize: '13px', width: '140px' } });
    const unitSelect = el('select', { style: { padding: '4px 8px', fontSize: '13px' } },
      el('option', { value: 'pcs' }, 'pcs'),
      el('option', { value: '100pcs' }, '100pcs'),
    );
    const amountDisplay = el('span', { style: { fontFamily: 'monospace', marginLeft: '8px' } }, '0');
    const removeBtn = el('button', {
      type: 'button',
      class: 'btn btn-danger',
      style: { padding: '4px 8px', fontSize: '13px' },
      onclick: () => {
        itemsContainer.removeChild(rowEl);
        const idx = itemsRows.indexOf(rowData);
        if (idx >= 0) itemsRows.splice(idx, 1);
        updateTotals();
      },
    }, '刪除');

    const rowEl = el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '8px' } },
      productSelect, qtyInput, priceInput, unitSelect, amountDisplay, removeBtn,
    );

    const rowData = {
      product_id: item.product_id || '',
      qty: item.qty || '',
      unit_price_cny: item.unit_price_cny != null ? centsToInput(item.unit_price_cny) : '',
      price_unit: item.price_unit || 'pcs',
    };

    for (const p of products) {
      productSelect.appendChild(el('option', { value: p.id, 'data-unit': p.price_unit || 'pcs' }, `${p.name}（${p.spec || ''}）`));
    }

    if (item.product_id) {
      productSelect.value = item.product_id;
    } else if (products.length > 0) {
      rowData.product_id = productSelect.value;
      rowData.price_unit = products[0].price_unit || 'pcs';
    }
    if (item.qty != null) qtyInput.value = item.qty;
    if (rowData.unit_price_cny !== '') priceInput.value = rowData.unit_price_cny;
    unitSelect.value = item.price_unit || rowData.price_unit || 'pcs';

    function updateAmount() {
      try {
        const qty = Number(qtyInput.value);
        const priceCents = priceInput.value === '' ? 0 : parseAmountOrThrow(priceInput.value, '單價');
        const amt = qty > 0 ? lineAmount(qty, priceCents, unitSelect.value) : 0;
        amountDisplay.textContent = money(amt);
        rowData.amount_cny = amt;
      } catch {
        amountDisplay.textContent = '—';
      }
      updateTotals();
    }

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
    priceInput.addEventListener('input', (e) => { rowData.unit_price_cny = e.target.value; updateAmount(); });
    unitSelect.addEventListener('change', (e) => { rowData.price_unit = e.target.value; updateAmount(); });

    updateAmount();
    itemsContainer.appendChild(rowEl);
    itemsRows.push(rowData);
    return rowData;
  }

  const totalsDisplay = el('div', {
    style: { marginTop: '16px', fontFamily: 'monospace', fontSize: '14px', color: '#6b6b6b' },
  }, '未稅：0.00 | 稅額：0.00 | 含稅：0.00 | 總成本：0.00');

  function updateTotals() {
    try {
      const form = {
        exchange_rate: Number(exchangeRateInput.value || 0),
        tax_rate: Number(taxRateInput.value || 0),
        tax_in_cost: taxInCostCheckbox.checked ? 1 : 0,
        customs_duty_twd: customsDutyInput.value === '' ? 0 : parseAmountOrThrow(customsDutyInput.value, '關稅'),
        freight_twd: freightInput.value === '' ? 0 : parseAmountOrThrow(freightInput.value, '運費'),
        items: itemsRows.map((it) => ({
          ...it,
          qty: Number(it.qty || 0),
          unit_price_cny: it.unit_price_cny === '' ? 0 : parseAmountOrThrow(String(it.unit_price_cny), '單價'),
        })),
      };
      const t = buildPurchaseTotals(form);
      totalsDisplay.textContent = `未稅（CNY）：${money(t.subtotal_cny)} | 稅額（CNY）：${money(t.tax_cny)} | 含稅（CNY）：${money(t.total_cny)} | 總成本（TWD）：${money(t.total_cost_twd)}`;
    } catch {
      totalsDisplay.textContent = '金額計算錯誤，請檢查輸入';
    }
  }

  exchangeRateInput.addEventListener('input', updateTotals);
  taxRateInput.addEventListener('input', updateTotals);
  taxInCostCheckbox.addEventListener('change', updateTotals);
  customsDutyInput.addEventListener('input', updateTotals);
  freightInput.addEventListener('input', updateTotals);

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
    style: { display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '760px' },
    onsubmit: async (e) => {
      e.preventDefault();
      errorBox.style.display = 'none';
      let formData;
      try {
        formData = {
          supplier_id: Number(supplierSelect.value),
          date: dateInput.value,
          exchange_rate: Number(exchangeRateInput.value),
          tax_rate: Number(taxRateInput.value || 0),
          tax_in_cost: taxInCostCheckbox.checked ? 1 : 0,
          paid: paidCheckbox.checked ? 1 : 0,
          customs_duty_twd: parseAmountOrThrow(customsDutyInput.value || '0', '關稅'),
          freight_twd: parseAmountOrThrow(freightInput.value || '0', '運費'),
          note: noteInput.value.trim(),
          items: itemsRows.map((it) => ({
            product_id: Number(it.product_id),
            qty: Number(it.qty),
            price_unit: it.price_unit,
            unit_price_cny: parseAmountOrThrow(String(it.unit_price_cny), '單價'),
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
    el('div', { style: { display: 'flex', gap: '12px', flexWrap: 'wrap' } },
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '供應商'),
        supplierSelect,
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '日期'),
        dateInput,
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '匯率'),
        exchangeRateInput,
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '稅率'),
        taxRateInput,
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'center' } },
        taxInCostCheckbox,
        el('label', { style: { fontSize: '13px', color: '#6b6b6b', marginLeft: '6px' } }, '稅額計入成本'),
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'center' } },
        paidCheckbox,
        el('label', { style: { fontSize: '13px', color: '#6b6b6b', marginLeft: '6px' } }, '已付款'),
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '關稅（元）'),
        customsDutyInput,
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '運費（元）'),
        freightInput,
      ),
    ),
    el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
      el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '備註'),
      noteInput,
    ),
    el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
      el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '明細'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost',
        onclick: () => addItemRow(),
        style: { padding: '4px 12px', fontSize: '13px' },
      }, '+ 新增品項'),
      itemsContainer,
    ),
    totalsDisplay,
    errorBox,
    el('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' } },
      deleteBtn,
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { location.hash = '#/purchases'; } }, '取消'),
      el('button', { class: 'btn btn-primary', type: 'submit' }, isNew ? '新增' : '儲存'),
    ),
  );

  wrap.replaceChildren(formEl);

  // 預設新增一筆空明細；若為新增模式，帶入上次匯率
  if (itemsRows.length === 0) addItemRow();
  if (isNew) await applyLastRate();

  // 如果是編輯，載入現有資料（API 回傳 { header, items }）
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

      // 替換明細
      itemsContainer.replaceChildren();
      itemsRows.length = 0;
      for (const item of purchase.items || []) {
        addItemRow(item);
      }
      updateTotals();
    } catch (err) {
      errorBox.textContent = `載入進貨單失敗：${err.message}`;
      errorBox.style.display = 'block';
    }
  }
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

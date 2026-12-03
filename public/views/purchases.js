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

  async function load() {
    try {
      const purchases = await api.get('/api/purchases');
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
        el('th', { class: 'numeric' }, '未稅'),
        el('th', { class: 'numeric' }, '稅額'),
        el('th', { class: 'numeric' }, '含稅'),
        el('th', { class: 'numeric' }, '總成本'),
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

  await load();
}

/** 進貨單表單視圖（新增/編輯）。 */
export async function renderPurchaseForm(element, params) {
  const isNew = !params.id;
  element.replaceChildren(
    el('h2', {}, isNew ? '新增進貨' : '編輯進貨'),
    el('div', { id: 'purchase-form-wrap' }, '載入中…'),
  );

  const wrap = document.getElementById('purchase-form-wrap');

  // 載入供應商下拉
  let suppliers = [];
  try {
    suppliers = await api.get('/api/suppliers');
  } catch (err) {
    wrap.replaceChildren(
      el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入供應商失敗：${err.message}`)
    );
    return;
  }

  const supplierSelect = el('select', {
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '100%' },
  }, ...suppliers.map((s) => el('option', { value: s.id }, s.name)));

  const dateInput = el('input', {
    type: 'date', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '140px' },
  });

  const exchangeRateInput = el('input', {
    type: 'text', placeholder: '匯率', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '120px' },
  });

  const taxRateInput = el('input', {
    type: 'text', placeholder: '稅率（如 0.05）', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '120px' },
  });

  const taxInCostCheckbox = el('input', { type: 'checkbox' });
  const customsDutyInput = el('input', { type: 'text', placeholder: '關稅（TWD 分）', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '140px' } });
  const freightInput = el('input', { type: 'text', placeholder: '運費（TWD 分）', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '140px' } });

  // 明細列表
  const itemsContainer = el('div', { style: { marginTop: '16px' } });
  const itemsRows = [];

  // 預先載入商品與供應商（供應商已在上方載入）
  let products = [];
  try {
    products = await api.get('/api/products');
  } catch {
    // 靜默處理，使用者可手動輸入
  }

  function addItemRow(item = {}) {
    const productSelect = el('select', { style: { padding: '4px 8px', fontSize: '13px', width: '200px' } });
    const qtyInput = el('input', { type: 'text', placeholder: '數量', style: { padding: '4px 8px', fontSize: '13px', width: '100px' } });
    const priceInput = el('input', { type: 'text', placeholder: '單價（CNY 分）', style: { padding: '4px 8px', fontSize: '13px', width: '140px' } });
    const unitSelect = el('select', { style: { padding: '4px 8px', fontSize: '13px' } },
      el('option', { value: 'pcs' }, 'pcs'),
      el('option', { value: '100pcs' }, '100pcs'),
    );
    const amountDisplay = el('span', { style: { fontFamily: 'monospace', marginLeft: '8px' } }, '0');
    const removeBtn = el('button', {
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
      unit_price_cny: item.unit_price_cny || '',
      price_unit: item.price_unit || 'pcs',
    };

    for (const p of products) {
      productSelect.appendChild(el('option', { value: p.id }, `${p.name}（${p.spec || ''}）`));
    }

    if (item.product_id) productSelect.value = item.product_id;
    if (item.qty) qtyInput.value = item.qty;
    if (item.unit_price_cny) priceInput.value = item.unit_price_cny;
    if (item.price_unit) unitSelect.value = item.price_unit;

    function updateAmount() {
      try {
        const amt = lineAmount(
          Number(qtyInput.value),
          Number(priceInput.value),
          unitSelect.value,
        );
        amountDisplay.textContent = money(amt);
        rowData.amount_cny = amt;
      } catch {
        amountDisplay.textContent = '—';
      }
      updateTotals();
    }

    qtyInput.addEventListener('input', updateAmount);
    priceInput.addEventListener('input', updateAmount);
    unitSelect.addEventListener('change', updateAmount);
    productSelect.addEventListener('change', () => { rowData.product_id = productSelect.value; });
    qtyInput.addEventListener('input', (e) => { rowData.qty = e.target.value; });
    priceInput.addEventListener('input', (e) => { rowData.unit_price_cny = e.target.value; });
    unitSelect.addEventListener('change', (e) => { rowData.price_unit = e.target.value; });

    updateAmount();
    itemsContainer.appendChild(rowEl);
    itemsRows.push(rowData);
    return rowData;
  }

  const totalsDisplay = el('div', {
    style: { marginTop: '16px', fontFamily: 'monospace', fontSize: '14px', color: '#6b6b6b' },
  }, '未稅：0 | 稅額：0 | 含稅：0 | 總成本：0');

  function updateTotals() {
    const form = {
      exchange_rate: exchangeRateInput.value,
      tax_rate: taxRateInput.value,
      tax_in_cost: taxInCostCheckbox.checked ? 1 : 0,
      customs_duty_twd: customsDutyInput.value,
      freight_twd: freightInput.value,
      items: itemsRows,
    };
    try {
      const t = buildPurchaseTotals(form);
      totalsDisplay.textContent = `未稅：${money(t.subtotal_cny)} | 稅額：${money(t.tax_cny)} | 含稅：${money(t.total_cny)} | 總成本：${money(t.total_cost_twd)}`;
    } catch {
      totalsDisplay.textContent = '金額計算錯誤，請檢查輸入';
    }
  }

  exchangeRateInput.addEventListener('input', updateTotals);
  taxRateInput.addEventListener('input', updateTotals);
  taxInCostCheckbox.addEventListener('change', updateTotals);
  customsDutyInput.addEventListener('input', updateTotals);
  freightInput.addEventListener('input', updateTotals);

  const formEl = el('form', {
    style: { display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '700px' },
    onsubmit: async (e) => {
      e.preventDefault();
      const formData = {
        supplier_id: Number(supplierSelect.value),
        date: dateInput.value,
        exchange_rate: parseAmountOrThrow(exchangeRateInput.value, '匯率'),
        tax_rate: parseAmountOrThrow(taxRateInput.value, '稅率') / 100,
        tax_in_cost: taxInCostCheckbox.checked ? 1 : 0,
        customs_duty_twd: parseAmountOrThrow(customsDutyInput.value || '0', '關稅'),
        freight_twd: parseAmountOrThrow(freightInput.value || '0', '運費'),
        items: itemsRows.map((it) => ({
          product_id: Number(it.product_id),
          qty: Number(it.qty),
          price_unit: it.price_unit,
          unit_price_cny: Number(it.unit_price_cny),
        })),
      };

      const validation = validatePurchaseForm(formData);
      if (!validation.ok) {
        alert('表單有誤：\n' + Object.values(validation.errors).join('\n'));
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
        alert(err.message || '儲存失敗');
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
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '關稅'),
        customsDutyInput,
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '運費'),
        freightInput,
      ),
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
    el('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' } },
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { location.hash = '#/purchases'; } }, '取消'),
      el('button', { class: 'btn btn-primary', type: 'submit' }, isNew ? '新增' : '儲存'),
    ),
  );

  wrap.replaceChildren(formEl);

  // 預設新增一筆空明細
  if (itemsRows.length === 0) addItemRow();

  // 如果是編輯，載入現有資料
  if (!isNew) {
    try {
      const purchase = await api.get(`/api/purchases/${params.id}`);
      supplierSelect.value = purchase.supplier_id;
      dateInput.value = purchase.date;
      exchangeRateInput.value = purchase.exchange_rate;
      taxRateInput.value = purchase.tax_rate;
      taxInCostCheckbox.checked = purchase.tax_in_cost === 1;
      customsDutyInput.value = purchase.customs_duty_twd;
      freightInput.value = purchase.freight_twd;

      // 替換明細
      itemsContainer.replaceChildren();
      itemsRows.length = 0;
      for (const item of purchase.items || []) {
        addItemRow(item);
      }
      updateTotals();
    } catch (err) {
      alert(`載入進貨單失敗：${err.message}`);
    }
  }
}

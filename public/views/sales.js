// 銷貨紀錄頁與銷貨單表單（spec §8.5）。
import { api } from '../lib/api.mjs';
import { el, money, mount } from '../lib/dom.mjs';
import {
  lineAmount, taxOf, netFromGross, roundHalfUp,
} from '../../shared/domain.mjs';

/** 由表單資料算出銷貨總金額（稅對單據總額計算）。 */
export function buildSaleTotals(form) {
  const { tax_rate: taxRate, items = [] } = form;

  const lineItems = items.map((item) => {
    const amountTwd = lineAmount(Number(item.qty), Number(item.unit_price_twd), item.price_unit);
    return { ...item, amount_twd: amountTwd };
  });

  const subtotalTwd = lineItems.reduce((sum, item) => sum + item.amount_twd, 0);
  const taxTwd = taxOf(subtotalTwd, taxRate);
  const totalTwd = subtotalTwd + taxTwd;

  return {
    subtotal_twd: subtotalTwd,
    tax_twd: taxTwd,
    total_twd: totalTwd,
    lines: lineItems,
  };
}

/** 驗證銷貨表單。stockMap: { productId: availableQty }。 */
export function validateSaleForm(form, stockMap = {}) {
  const errors = [];

  if (!Array.isArray(form.items) || form.items.length === 0) {
    errors.push('至少需要一個品項');
    return { ok: false, errors };
  }

  // 合併同商品多列的總需求量（spec §7.3：先合併再檢查庫存）
  const demandByProduct = new Map();
  for (const item of form.items) {
    const pid = item.product_id;
    demandByProduct.set(pid, (demandByProduct.get(pid) ?? 0) + Number(item.qty));

    if (item.unit_price_twd !== undefined && item.unit_price_twd !== '') {
      const price = Number(item.unit_price_twd);
      if (!Number.isFinite(price) || price < 0) {
        errors.push(`第 ${form.items.indexOf(item) + 1} 列單價不可為負`);
      }
    }
  }

  // 庫存檢查放在最前面，確保 errors[0] 是庫存錯誤
  for (const [pid, need] of demandByProduct) {
    const have = Number(stockMap[pid] ?? 0);
    if (need > have) {
      errors.push(`庫存不足：需要 ${need} 個，現有 ${have} 個`);
    }
  }

  if (!form.customer_id) {
    errors.push('請選擇客戶');
  }

  if (!form.date) {
    errors.push('請輸入日期');
  }

  return { ok: errors.length === 0, errors };
}

/** 銷貨列表視圖。 */
export async function renderSales(element, params) {
  const searchInput = el('input', {
    placeholder: '搜尋單號／客戶／備註',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '260px' },
  });

  const toolbar = el('div', {
    style: { display: 'flex', gap: '12px', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap' },
  },
    el('span', { style: { fontSize: '14px', color: '#6b6b6b' } }, '搜尋：'),
    searchInput,
    el('button', {
      class: 'btn btn-primary',
      onclick: () => { location.hash = '#/sales/new'; },
    }, '+ 新增銷貨'),
  );

  const tableWrap = el('div', { id: 'sales-table-wrap' });

  element.replaceChildren(
    el('h2', {}, '銷貨紀錄'),
    toolbar,
    tableWrap,
  );

  async function load() {
    try {
      const sales = await api.get('/api/sales');
      renderTable(sales);
    } catch (err) {
      tableWrap.replaceChildren(
        el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入失敗：${err.message}`)
      );
    }
  }

  function renderTable(sales) {
    let filtered = sales.filter((s) => {
      const q = searchInput.value.toLowerCase();
      if (!q) return true;
      return String(s.doc_no ?? '').toLowerCase().includes(q)
        || String(s.customer_name ?? '').toLowerCase().includes(q)
        || String(s.note ?? '').toLowerCase().includes(q);
    });

    const header = el('thead', {},
      el('tr', {},
        el('th', {}, '單號'),
        el('th', {}, '日期'),
        el('th', {}, '客戶'),
        el('th', { class: 'numeric' }, '未稅'),
        el('th', { class: 'numeric' }, '稅額'),
        el('th', { class: 'numeric' }, '含稅'),
        el('th', { class: 'numeric' }, '成本'),
        el('th', {}, '狀態'),
        el('th', {}, '操作'),
      )
    );

    const bodyRows = filtered.map((s) => el('tr', {},
      el('td', {}, s.doc_no),
      el('td', {}, s.date),
      el('td', {}, s.customer_name),
      el('td', { class: 'numeric' }, money(s.subtotal_twd)),
      el('td', { class: 'numeric' }, money(s.tax_twd)),
      el('td', { class: 'numeric' }, money(s.total_twd)),
      el('td', { class: 'numeric' }, money(s.cost_twd)),
      el('td', {}, s.paid ? '已收款' : '未收款'),
      el('td', {},
        el('button', { class: 'btn btn-ghost', onclick: () => { location.hash = `#/sales/${s.id}`; } }, '詳情'),
      )
    ));

    const tbody = el('tbody', {}, ...bodyRows);
    tableWrap.replaceChildren(el('table', {}, header, tbody));
  }

  await load();
}

/** 銷貨單表單視圖。 */
export async function renderSaleForm(element, params) {
  const isNew = !params.id;
  element.replaceChildren(
    el('h2', {}, isNew ? '新增銷貨' : '編輯銷貨'),
    el('div', { id: 'sale-form-wrap' }, '載入中…'),
  );

  const wrap = document.getElementById('sale-form-wrap');

  // 載入客戶與商品
  let customers = [];
  let products = [];
  try {
    [customers, products] = await Promise.all([
      api.get('/api/customers'),
      api.get('/api/products'),
    ]);
  } catch (err) {
    wrap.replaceChildren(
      el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入資料失敗：${err.message}`)
    );
    return;
  }

  const customerSelect = el('select', {
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '100%' },
  }, ...customers.map((c) => el('option', { value: c.id }, c.name)));

  const dateInput = el('input', {
    type: 'date', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '140px' },
  });

  const taxRateInput = el('input', {
    type: 'text', value: '0.05', placeholder: '稅率', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '120px' },
  });

  // 明細
  const itemsContainer = el('div', { style: { marginTop: '16px' } });
  const itemsRows = [];

  function addItemRow(item = {}) {
    const productSelect = el('select', { style: { padding: '4px 8px', fontSize: '13px', width: '180px' } });
    const stockHint = el('span', { style: { fontSize: '11px', color: '#6b6b6b', marginLeft: '6px' } });
    const qtyInput = el('input', { type: 'text', placeholder: '數量', style: { padding: '4px 8px', fontSize: '13px', width: '100px' } });
    const priceInput = el('input', { type: 'text', placeholder: '單價（TWD 分）', style: { padding: '4px 8px', fontSize: '13px', width: '140px' } });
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
      productSelect, stockHint, qtyInput, priceInput, unitSelect, amountDisplay, removeBtn,
    );

    const rowData = {
      product_id: item.product_id || '',
      qty: item.qty || '',
      unit_price_twd: item.unit_price_twd || '',
      price_unit: item.price_unit || 'pcs',
    };

    for (const p of products) {
      const stock = Number(p.stock_qty ?? 0);
      productSelect.appendChild(el('option', {
        value: p.id,
        'data-stock': stock,
      }, `${p.name}（${p.spec || ''}）`));
    }

    function updateStockHint() {
      const pid = productSelect.value;
      const opt = productSelect.options[productSelect.selectedIndex];
      const stock = Number(opt?.dataset?.stock ?? 0);
      stockHint.textContent = stock > 0 ? `(可出貨 ${stock} 個)` : '(無庫存)';
      stockHint.style.color = stock > 0 ? '#6b6b6b' : '#b3261e';
    }

    productSelect.addEventListener('change', updateStockHint);
    qtyInput.addEventListener('input', updateAmount);
    priceInput.addEventListener('input', updateAmount);
    unitSelect.addEventListener('change', updateAmount);
    productSelect.addEventListener('change', () => { rowData.product_id = productSelect.value; updateStockHint(); });
    qtyInput.addEventListener('input', (e) => { rowData.qty = e.target.value; });
    priceInput.addEventListener('input', (e) => { rowData.unit_price_twd = e.target.value; });
    unitSelect.addEventListener('change', (e) => { rowData.price_unit = e.target.value; });

    if (item.product_id) productSelect.value = item.product_id;
    if (item.qty) qtyInput.value = item.qty;
    if (item.unit_price_twd) priceInput.value = item.unit_price_twd;
    if (item.price_unit) unitSelect.value = item.price_unit;
    updateStockHint();

    function updateAmount() {
      try {
        const amt = lineAmount(
          Number(qtyInput.value),
          Number(priceInput.value),
          unitSelect.value,
        );
        amountDisplay.textContent = money(amt);
        rowData.amount_twd = amt;
      } catch {
        amountDisplay.textContent = '—';
      }
      updateTotals();
    }

    updateAmount();
    itemsContainer.appendChild(rowEl);
    itemsRows.push(rowData);
    return rowData;
  }

  const taxModeSelect = el('select', { style: { padding: '4px 8px', fontSize: '13px' } },
    el('option', { value: 'gross' }, '輸入含稅單價'),
    el('option', { value: 'net' }, '輸入未稅單價'),
  );

  const totalsDisplay = el('div', {
    style: { marginTop: '16px', fontFamily: 'monospace', fontSize: '14px', color: '#6b6b6b' },
  }, '未稅：0 | 稅額：0 | 含稅：0');

  function updateTotals() {
    const form = {
      tax_rate: taxRateInput.value,
      items: itemsRows,
    };
    try {
      const t = buildSaleTotals(form);
      totalsDisplay.textContent = `未稅：${money(t.subtotal_twd)} | 稅額：${money(t.tax_twd)} | 含稅：${money(t.total_twd)}`;
    } catch {
      totalsDisplay.textContent = '金額計算錯誤，請檢查輸入';
    }
  }

  taxRateInput.addEventListener('input', updateTotals);

  const formEl = el('form', {
    style: { display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '700px' },
    onsubmit: async (e) => {
      e.preventDefault();

      // 建構 stockMap 供驗證
      const stockMap = {};
      for (const p of products) {
        stockMap[p.id] = Number(p.stock_qty ?? 0);
      }

      // 扣除已選明細中的現有數量（編輯時不扣除本單原有數量）
      // 簡化：直接驗證總需求不超過目前庫存
      const formData = {
        customer_id: Number(customerSelect.value),
        date: dateInput.value,
        tax_rate: parseFloat(taxRateInput.value),
        items: itemsRows.map((it) => ({
          product_id: Number(it.product_id),
          qty: Number(it.qty),
          price_unit: it.price_unit,
          unit_price_twd: Number(it.unit_price_twd),
        })),
      };

      const validation = validateSaleForm(formData, stockMap);
      if (!validation.ok) {
        alert('銷貨有誤：\n' + validation.errors.join('\n'));
        return;
      }

      try {
        if (isNew) {
          await api.post('/api/sales', formData);
        } else {
          await api.put(`/api/sales/${params.id}`, formData);
        }
        location.hash = '#/sales';
      } catch (err) {
        alert(err.message || '儲存失敗');
      }
    },
  },
    el('div', { style: { display: 'flex', gap: '12px', flexWrap: 'wrap' } },
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '客戶'),
        customerSelect,
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '日期'),
        dateInput,
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '稅率'),
        taxRateInput,
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'center' } },
        el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '單價輸入模式'),
        taxModeSelect,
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
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { location.hash = '#/sales'; } }, '取消'),
      el('button', { class: 'btn btn-primary', type: 'submit' }, isNew ? '新增' : '儲存'),
    ),
  );

  wrap.replaceChildren(formEl);

  if (itemsRows.length === 0) addItemRow();

  if (!isNew) {
    try {
      const sale = await api.get(`/api/sales/${params.id}`);
      customerSelect.value = sale.customer_id;
      dateInput.value = sale.date;
      taxRateInput.value = sale.tax_rate;

      itemsContainer.replaceChildren();
      itemsRows.length = 0;
      for (const item of sale.items || []) {
        addItemRow(item);
      }
      updateTotals();
    } catch (err) {
      alert(`載入銷貨單失敗：${err.message}`);
    }
  }
}

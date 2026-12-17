// 銷貨紀錄頁與銷貨單表單（spec §8.5）。
import { api } from '../lib/api.mjs';
import { el, money, twdMoney, lineItemCell, confirmDialog, alertDialog, partyOptionLabel } from '../lib/dom.mjs';
import { canWrite } from '../lib/role.mjs';
import {
  lineAmount, taxOf, netFromGross, parseAmountOrThrow, qtyToMilli,
} from '../../shared/domain.mjs';
import { createPager } from '../lib/pager.mjs';
import { createProductPicker } from '../lib/product-picker.mjs';
import { createSetComponentsEditor } from '../lib/set-components-editor.mjs';
import { paymentBadge, paymentSection, taxRateSelect } from './_payments.js';
import { attachmentSection } from '../lib/attachments.mjs';
import { openDocPrint } from '../lib/doc-print.mjs';

/** 建立銷貨列表 API 查詢字串（純函式）。 */
export function buildSaleListQuery({
  q = '',
  from = '',
  to = '',
  date = '',
  customer_id = '',
  paid = '',
  invoice_status = '',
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
  if (customer_id !== '' && customer_id != null) qs.set('customer_id', String(customer_id));
  if (paid !== '' && paid != null) qs.set('paid', String(paid));
  if (invoice_status) qs.set('invoice_status', String(invoice_status));
  if (sort) qs.set('sort', sort);
  if (dir) qs.set('dir', dir);
  if (page !== '' && page != null) qs.set('page', String(page));
  if (page_size !== '' && page_size != null) qs.set('page_size', String(page_size));
  return qs.toString();
}

/** 銷貨列表列的視覺辨識 class。 */
export function saleRowClass() {
  return 'row-sale';
}

/** 整數分 → 輸入欄位字串（元，去掉多餘小數 0）。 */
function centsToInputText(cents) {
  if (cents == null) return '';
  const n = Math.trunc(Number(cents));
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0').replace(/0+$/, '');
  return frac ? `${sign}${whole}.${frac}` : `${sign}${whole}`;
}

/** 該列是否應由系統自動帶價（編輯既有單或手動覆寫者不算）。 */
export function shouldAutoPrice(row) {
  return Boolean(row && row.product_id && row.autoPriced === true && row.priceManual !== true);
}

/** 解析結果 → 單價輸入欄位字串（依未稅／含稅模式換算）。無價回空字串。 */
export function autoPriceInputValue(resolved, { taxMode = 'net', taxRate = 0 } = {}) {
  if (!resolved || resolved.price_twd == null) return '';
  let cents = Number(resolved.price_twd);
  if (taxMode === 'gross') cents += taxOf(cents, Number(taxRate || 0));
  return centsToInputText(cents);
}

/** 非同步帶價回應是否仍可套用（避免舊回應覆蓋新選擇或手動輸入）。 */
export function canApplyPriceResponse({
  seq, latestSeq, productId, rowProductId, customerId, currentCustomerId,
} = {}) {
  return seq === latestSeq
    && productId !== '' && productId != null
    && String(productId) === String(rowProductId)
    && String(customerId) === String(currentCustomerId);
}

/** 銷貨明細已存 set 組成快照的顯示文字。 */
export function formatSaleComponentsSnapshot(item) {
  if (!item || item.price_unit !== 'set' || !Array.isArray(item.components) || item.components.length === 0) {
    return '';
  }
  return item.components
    .map((c) => `${c.component_name ?? `#${c.component_product_id}`}×${c.qty_per_set}`)
    .join('、');
}

/** 由表單資料算出銷貨總金額（稅對單據總額計算）。 */
export function buildSaleTotals(form) {
  const { tax_rate: taxRate, items = [] } = form;

  const lineItems = items.map((item) => {
    const amountTwd = lineAmount(
      Number(item.qty), Number(item.unit_price_twd), item.price_unit,
    );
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

  // 合併同商品多列的總需求量（spec §7.3：先合併再檢查庫存）。
  // 數量一律換成千分之一整數比較，避免 0.1 + 0.2 這類浮點誤差。
  const demandByProduct = new Map();
  for (let i = 0; i < form.items.length; i++) {
    const item = form.items[i];
    const pid = item.product_id;

    const qty = Number(item.qty);
    if (!Number.isFinite(qty) || qty <= 0) {
      errors.push(`第 ${i + 1} 列數量必須大於 0`);
      continue;
    }
    if (!Number.isInteger(qty)) {
      errors.push(`第 ${i + 1} 列數量必須是整數（pcs 以個計、set 以組計）`);
      continue;
    }
    const qtyMilli = qtyToMilli(qty, '數量');
    if (item.price_unit === 'set') {
      if (!item.components?.length) {
        errors.push(`第 ${i + 1} 列 set 未定義組成零件`);
      } else {
        for (const c of item.components) {
          const qps = Number(c.qty_per_set);
          if (!Number.isFinite(qps) || qps <= 0) {
            errors.push(`第 ${i + 1} 列 set 組成每組用量必須大於 0 且最多 3 位小數`);
            continue;
          }
          let qpsMilli;
          try {
            qpsMilli = qtyToMilli(qps, '每組用量');
          } catch {
            errors.push(`第 ${i + 1} 列 set 組成每組用量必須大於 0 且最多 3 位小數`);
            continue;
          }
          if (!c.component_product_id) {
            errors.push(`第 ${i + 1} 列 set 組成零件不正確`);
            continue;
          }
          const totalTimes1000 = qtyMilli * qpsMilli;
          if (totalTimes1000 % 1000 !== 0) {
            errors.push(`第 ${i + 1} 列 set 組成總用量超出千分位精度`);
            continue;
          }
          const needMilli = totalTimes1000 / 1000;
          demandByProduct.set(c.component_product_id,
            (demandByProduct.get(c.component_product_id) ?? 0) + needMilli);
        }
      }
    } else {
      demandByProduct.set(pid, (demandByProduct.get(pid) ?? 0) + qtyMilli);
    }

    if (item.unit_price_twd !== undefined && item.unit_price_twd !== '') {
      const price = Number(item.unit_price_twd);
      if (!Number.isFinite(price) || price < 0) {
        errors.push(`第 ${i + 1} 列單價不可為負`);
      }
    }
    if (item.price_unit && !['pcs', 'set'].includes(item.price_unit)) {
      errors.push(`第 ${i + 1} 列計價單位僅 pcs 或 set（100pcs 已移除）`);
    }
  }

  // 庫存檢查放在最前面，確保 errors[0] 是庫存錯誤
  for (const [pid, needMilli] of demandByProduct) {
    const haveMilli = qtyToMilli(Number(stockMap[pid] ?? 0), '庫存');
    if (needMilli > haveMilli) {
      errors.push(`庫存不足：需要 ${needMilli / 1000} 個，現有 ${haveMilli / 1000} 個`);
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
  const searchInput = el('input', { type: 'search', class: 'search-input', placeholder: '搜尋單號、客戶、發票號碼或備註…' });
  const fromInput = el('input', { type: 'date', style: { width: '150px' } });
  const toInput = el('input', { type: 'date', style: { width: '150px' } });
  const exactDateInput = el('input', { type: 'date', style: { width: '150px' } });
  const customerSelect = el('select', { style: { minWidth: '160px' } }, el('option', { value: '' }, '全部客戶'));
  const statusSelect = el('select', { style: { minWidth: '130px' } },
    el('option', { value: '' }, '全部狀態'),
    el('option', { value: '0' }, '未收款'),
    el('option', { value: '1' }, '已收款'),
  );
  const invoiceStatusSelect = el('select', { style: { minWidth: '140px' }, 'aria-label': '發票狀態' },
    el('option', { value: '' }, '全部發票'),
    el('option', { value: 'not_issued' }, '未開立發票'),
    el('option', { value: 'issued' }, '已開立'),
    el('option', { value: 'void' }, '已作廢'),
  );
  const sortSelect = el('select', { style: { minWidth: '170px' } },
    el('option', { value: 'date:desc' }, '日期 新→舊'),
    el('option', { value: 'date:asc' }, '日期 舊→新'),
    el('option', { value: 'doc_no:desc' }, '單號 新→舊'),
    el('option', { value: 'doc_no:asc' }, '單號 舊→新'),
    el('option', { value: 'total_twd:desc' }, '金額 高→低'),
    el('option', { value: 'total_twd:asc' }, '金額 低→高'),
    el('option', { value: 'updated_at:desc' }, '更新 新→舊'),
    el('option', { value: 'updated_at:asc' }, '更新 舊→新'),
  );
  const clearBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '清除篩選');

  const toolbar = el('div', { class: 'toolbar' },
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '搜尋'), searchInput),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '起日'), fromInput),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '迄日'), toInput),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '單日'), exactDateInput),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '客戶'), customerSelect),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '狀態'), statusSelect),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '發票'), invoiceStatusSelect),
    el('div', { class: 'toolbar-group' }, el('span', { class: 'toolbar-label' }, '排序'), sortSelect),
    clearBtn,
    el('div', { class: 'toolbar-spacer' }),
    ...(canWrite() ? [el('button', { class: 'btn btn-primary', onclick: () => { location.hash = '#/sales/new'; } }, '+ 新增銷貨')] : []),
  );

  const tableWrap = el('div', { id: 'sales-table-wrap' });
  let currentPage = 1;
  const pager = createPager((page) => { currentPage = page; load(); });
  element.replaceChildren(toolbar, tableWrap, pager.element);

  async function loadCustomers() {
    try {
      const customers = await api.get('/api/customers?includeInactive=true');
      for (const c of customers) {
        customerSelect.appendChild(el('option', { value: String(c.id) }, partyOptionLabel(c)));
      }
    } catch {
      // 篩選器失敗不阻擋主列表
    }
  }

  async function load() {
    tableWrap.replaceChildren(el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')));
    try {
      const [sort, dir] = sortSelect.value.split(':');
      const q = buildSaleListQuery({
        q: searchInput.value.trim(),
        from: fromInput.value,
        to: toInput.value,
        date: exactDateInput.value,
        customer_id: customerSelect.value,
        paid: statusSelect.value,
        invoice_status: invoiceStatusSelect.value,
        sort,
        dir,
        page: currentPage,
        page_size: 50,
      });
      const pageResult = await api.getPage(`/api/sales?${q}`);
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

  function renderTable(sales) {
    if (sales.length === 0) {
      tableWrap.replaceChildren(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '沒有符合的銷貨紀錄'),
          el('div', { class: 'empty-state-desc' }, '調整搜尋條件，或新增一筆銷貨。'),
        )
      );
      return;
    }

    const header = el('thead', {},
      el('tr', {},
        el('th', {}, '單號'),
        el('th', {}, '日期'),
        el('th', {}, '到期日'),
        el('th', {}, '客戶'),
        el('th', { class: 'numeric' }, '未稅'),
        el('th', { class: 'numeric' }, '稅額'),
        el('th', { class: 'numeric' }, '含稅'),
        el('th', { class: 'numeric' }, '成本'),
        el('th', {}, '狀態'),
        el('th', {}, '發票'),
        el('th', {}, '操作'),
      )
    );

    const bodyRows = sales.map((sRow) => el('tr', { class: saleRowClass() },
      el('td', { class: 'mono', style: { fontSize: '13px' } }, sRow.doc_no),
      el('td', {}, sRow.date),
      el('td', {}, sRow.due_date ? `${sRow.due_date}${sRow.due_date_estimated ? '（推算）' : ''}` : '—'),
      el('td', { style: { fontWeight: '500' } }, sRow.customer_name),
      el('td', { class: 'numeric' }, twdMoney(sRow.subtotal_twd)),
      el('td', { class: 'numeric' }, twdMoney(sRow.tax_twd)),
      el('td', { class: 'numeric' }, twdMoney(sRow.total_twd)),
      el('td', { class: 'numeric' }, sRow.cost_twd == null ? '—' : twdMoney(sRow.cost_twd)),
      el('td', {},
        el('span', { class: 'badge badge-sale', style: { marginRight: '6px' } }, '銷貨'),
        paymentBadge(sRow, 'sale'),
      ),
      el('td', { class: 'mono', style: { fontSize: '13px' } },
        sRow.invoice_status === 'issued' ? (sRow.invoice_no ?? '已開立')
          : sRow.invoice_status === 'void' ? `${sRow.invoice_no ?? ''}（已作廢）`
            : '未開立'),
      el('td', {},
        el('button', { class: 'btn btn-ghost btn-sm', onclick: () => { location.hash = `#/sales/${sRow.id}`; } }, '詳情'),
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
  customerSelect.addEventListener('change', reloadFromFirstPage);
  statusSelect.addEventListener('change', reloadFromFirstPage);
  invoiceStatusSelect.addEventListener('change', reloadFromFirstPage);
  sortSelect.addEventListener('change', reloadFromFirstPage);
  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    fromInput.value = '';
    toInput.value = '';
    exactDateInput.value = '';
    customerSelect.value = '';
    statusSelect.value = '';
    invoiceStatusSelect.value = '';
    sortSelect.value = 'date:desc';
    reloadFromFirstPage();
  });

  await loadCustomers();
  await load();
}

/** 銷貨單表單視圖。 */
export async function renderSaleForm(element, params) {
  const isNew = !params?.id || params.id === 'new';
  let loadedUpdatedAt = null; // B-15 樂觀鎖版本
  element.replaceChildren(
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…'))
  );

  let customers = [];
  let settings = {};
  let isAdmin = false;
  try {
    [customers, settings] = await Promise.all([
      api.get('/api/customers'),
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
    return centsToInputText(cents);
  }

  const _now = new Date();
  const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;

  const customerSelect = el('select', { style: { width: '100%' } },
    ...customers.map((c) => el('option', { value: c.id }, partyOptionLabel(c)))
  );
  const dateInput = el('input', { type: 'date', value: isNew ? today : '', style: { width: '160px' } });
  const dueDateInput = el('input', { type: 'date', 'aria-label': '到期日', style: { width: '160px' } });
  const dueHint = el('span', { style: { fontSize: '11px', color: 'var(--muted)', display: 'block' } },
    isNew ? '留空依客戶付款條件自動推算' : '到期日快照，可逐單修改（留稽核）');
  const taxRateInput = taxRateSelect(isNew ? (settings.default_tax_rate || '0.05') : '0.05');
  const taxModeSelect = el('select', {},
    el('option', { value: 'net' }, '輸入未稅單價'),
    el('option', { value: 'gross' }, '輸入含稅單價'),
  );
  const noteInput = el('input', { type: 'text', placeholder: '備註（選填）', style: { width: '100%' } });
  const invoiceNoInput = el('input', { type: 'text', placeholder: '例：AB12345678', style: { width: '180px' } });
  const invoiceDateInput = el('input', { type: 'date', style: { width: '160px' } });
  const invoiceStatusSelect = el('select', { style: { width: '140px' }, 'aria-label': '發票狀態' },
    el('option', { value: 'not_issued' }, '未開立'),
    el('option', { value: 'issued' }, '已開立'),
    el('option', { value: 'void' }, '已作廢'));
  const errorBox = el('div', { class: 'field-error', style: { display: 'none' } });

  const originalQtyByProduct = new Map();

  const itemsContainer = el('div', { class: 'line-items' });
  const itemsRows = [];

  function resolveNetUnitPriceCents(rawPrice) {
    if (rawPrice === '' || rawPrice == null) return 0;
    const enteredCents = parseAmountOrThrow(String(rawPrice), '單價');
    if (taxModeSelect.value === 'gross') {
      const rate = Number(taxRateInput.value || 0);
      return netFromGross(enteredCents, rate);
    }
    return enteredCents;
  }

  function addItemRow(item = {}) {
    const picker = createProductPicker({
      onSelect: (product) => {
        rowData.product_id = product?.id ?? '';
        rowData.product_type = product?.product_type ?? 'part';
        rowData.stock_qty = product?.stock_qty ?? null;
        rowData.buildable_qty = product?.buildable_qty ?? null;
        rowData.autoPriced = Boolean(product);
        rowData.priceManual = false;
        if (product?.price_unit) {
          unitSelect.value = product.price_unit;
          rowData.price_unit = unitSelect.value;
        }
        if (rowData.product_type === 'set') {
          componentsEditor.setComponents(product?.components ?? []);
          componentsWrap.style.display = '';
        } else {
          componentsEditor.setComponents([]);
          componentsWrap.style.display = 'none';
        }
        updateStockHint();
        updateAmount();
        if (product && shouldAutoPrice(rowData)) resolvePriceForRow(rowData);
      },
    });
    const productContainer = picker.container;
    const stockHint = el('span', { style: { fontSize: '11px', color: 'var(--muted)', marginTop: '2px', display: 'block' } });
    const qtyInput = el('input', { type: 'text', placeholder: '數量' });
    const priceInput = el('input', { type: 'text', placeholder: '單價 (TWD)' });
    const unitSelect = el('select', { disabled: true, 'aria-label': '單位（依商品類型）' },
      el('option', { value: 'pcs' }, 'pcs（每個）'),
      el('option', { value: 'set' }, 'set（每組）')
    );
    const setHint = el('span', { style: { fontSize: '11px', color: 'var(--muted)', marginTop: '2px', display: 'block' } });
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

    const priceSourceHint = el('div', { style: { fontSize: '11px', color: 'var(--muted)' } },
      item.unit_price_twd != null ? '來源：原單單價' : '');
    const componentsEditor = createSetComponentsEditor(item.components ?? [], {
      onChange: () => updateAmount(),
    });
    const savedSnapshotText = formatSaleComponentsSnapshot(item);
    const snapshotHint = savedSnapshotText
      ? el('div', { style: { fontSize: '11px', color: 'var(--muted)', marginBottom: '6px' } },
        `原單已存組成快照：${savedSnapshotText}`)
      : null;
    const componentsWrap = el('div', {
      style: { display: item.price_unit === 'set' ? '' : 'none', margin: '4px 0 10px' },
    }, ...(snapshotHint ? [snapshotHint] : []), componentsEditor.element);
    const rowEl = el('div', {},
      el('div', { class: 'line-item-row' },
        lineItemCell('商品', productContainer, stockHint),
        lineItemCell('數量', qtyInput),
        lineItemCell('單價 (TWD)', priceInput, priceSourceHint),
        lineItemCell('單位', unitSelect, setHint),
        lineItemCell('小計', amountDisplay),
        el('div', { class: 'line-item-actions' }, removeBtn),
      ),
      componentsWrap,
    );

    const rowData = {
      product_id: item.product_id || '',
      product_type: item.product_type || (item.price_unit === 'set' ? 'set' : 'part'),
      qty: item.qty || '',
      unit_price_twd: item.unit_price_twd != null ? centsToInput(item.unit_price_twd) : '',
      price_unit: item.price_unit || 'pcs',
      stock_qty: item.product_stock_qty ?? null,
      buildable_qty: item.buildable_qty ?? null,
      componentsEditor,
      priceInput,
      priceSourceHint,
      qtyInput,
      updateStockHint: null,
      // 既有單載入不自動覆寫單價；使用者在 picker 重新選商品才視為自動帶價。
      autoPriced: false,
      priceManual: false,
      _priceSeq: 0,
    };

    function updateStockHint() {
      if (rowData.product_type === 'set') {
        const buildable = rowData.buildable_qty;
        stockHint.textContent = buildable != null ? `可組 ${buildable} 組` : '';
        stockHint.style.color = buildable > 0 ? 'var(--muted)' : 'var(--danger)';
        setHint.textContent = '數量請填組數，組成可臨時調整';
        return;
      }
      const pid = Number(rowData.product_id);
      const baseMilli = qtyToMilli(Number(rowData.stock_qty ?? 0), '庫存');
      const originalMilli = Number(originalQtyByProduct.get(pid) ?? 0);
      const stock = (baseMilli + originalMilli) / 1000;
      stockHint.textContent = stock > 0 ? `可出貨 ${stock} 個` : '無庫存';
      stockHint.style.color = stock > 0 ? 'var(--muted)' : 'var(--danger)';
      setHint.textContent = '';
    }
    rowData.updateStockHint = updateStockHint;

    function updateAmount() {
      componentsEditor.refreshWarnings(Number(qtyInput.value) || 1);
      try {
        const qty = Number(qtyInput.value);
        const unitCents = resolveNetUnitPriceCents(priceInput.value);
        const amt = qty > 0
          ? lineAmount(qty, unitCents, unitSelect.value)
          : 0;
        amountDisplay.textContent = money(amt);
        rowData.amount_twd = amt;
      } catch {
        amountDisplay.textContent = '—';
      }
      updateTotals();
    }
    rowData.updateAmount = updateAmount;

    qtyInput.addEventListener('input', (e) => { rowData.qty = e.target.value; updateAmount(); });
    priceInput.addEventListener('input', (e) => {
      rowData.unit_price_twd = e.target.value;
      rowData.priceManual = true;
      priceSourceHint.textContent = '來源：手動';
      updateAmount();
    });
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
    unitSelect.value = item.price_unit || rowData.price_unit || 'pcs';
    updateStockHint();

    updateAmount();
    itemsContainer.appendChild(rowEl);
    itemsRows.push(rowData);
    return rowData;
  }

  // SET-9：選客戶/商品自動帶入客戶別價格（無設定帶預設價），可手動覆寫。
  // 查無價時清空欄位；以 request token 與 product/customer 一致性避免舊回應覆蓋。
  async function resolvePriceForRow(row) {
    if (!shouldAutoPrice(row) || !row.product_id || !customerSelect.value) return;
    const productId = row.product_id;
    const customerId = customerSelect.value;
    const seq = (row._priceSeq ?? 0) + 1;
    row._priceSeq = seq;
    try {
      const resolved = await api.get(
        `/api/customer-prices/resolve?customer_id=${encodeURIComponent(customerId)}&product_id=${encodeURIComponent(productId)}&date=${encodeURIComponent(dateInput.value || today)}`,
      );
      if (!canApplyPriceResponse({
        seq,
        latestSeq: row._priceSeq,
        productId,
        rowProductId: row.product_id,
        customerId,
        currentCustomerId: customerSelect.value,
      })) return;
      if (!shouldAutoPrice(row)) return;
      const value = autoPriceInputValue(resolved, {
        taxMode: taxModeSelect.value,
        taxRate: taxRateInput.value,
      });
      row.unit_price_twd = value;
      if (row.priceInput) row.priceInput.value = value;
      if (row.priceSourceHint) {
        row.priceSourceHint.textContent = resolved.source === 'customer'
          ? `來源：客戶別價（生效 ${resolved.effective_from}，依單據日 ${resolved.as_of}）`
          : resolved.source === 'default' ? '來源：預設價' : '來源：無設定，請手動輸入';
      }
      row.updateAmount?.();
    } catch {
      // 帶價失敗不阻擋手動輸入
    }
  }
  customerSelect.addEventListener('change', () => {
    for (const row of itemsRows) {
      if (shouldAutoPrice(row)) resolvePriceForRow(row);
    }
  });
  dateInput.addEventListener('change', () => {
    for (const row of itemsRows) {
      if (shouldAutoPrice(row)) resolvePriceForRow(row);
    }
  });
  function repriceForTaxChange() {
    for (const row of itemsRows) {
      row.updateAmount?.();
      if (shouldAutoPrice(row)) resolvePriceForRow(row);
    }
    updateTotals();
  }

  const totalsDisplay = el('div', { class: 'totals-bar' },
    totalItem('未稅', '0.00', 't-sub'),
    totalItem('稅額', '0.00', 't-tax'),
    totalItem('含稅合計', '0.00', 't-total', true),
  );

  function setTotal(id, val) {
    const eln = totalsDisplay.querySelector(`[data-k="${id}"]`);
    if (eln) eln.textContent = val;
  }

  function updateTotals() {
    try {
      const form = {
        tax_rate: Number(taxRateInput.value || 0),
        items: itemsRows.map((it) => ({
          ...it,
          qty: Number(it.qty || 0),
          unit_price_twd: resolveNetUnitPriceCents(it.unit_price_twd),
        })),
      };
      const t = buildSaleTotals(form);
      setTotal('t-sub', twdMoney(t.subtotal_twd));
      setTotal('t-tax', twdMoney(t.tax_twd));
      setTotal('t-total', twdMoney(t.total_twd));
    } catch {
      ['t-sub', 't-tax', 't-total'].forEach((k) => setTotal(k, '—'));
    }
  }

  taxRateInput.addEventListener('input', repriceForTaxChange);
  taxModeSelect.addEventListener('change', repriceForTaxChange);

  const deleteBtn = !isNew && isAdmin ? el('button', {
    type: 'button',
    class: 'btn btn-danger',
    onclick: async () => {
      const ok = await confirmDialog({
        title: '刪除銷貨單',
        message: '確定要刪除此銷貨單嗎？庫存將會自動回沖。',
        confirmText: '確認刪除',
        danger: true,
      });
      if (!ok) return;
      errorBox.style.display = 'none';
      try {
        const deleted = await api.del(`/api/sales/${params.id}`);
        if (deleted?.warning) {
          await alertDialog({ title: '刪除銷貨單', message: `單據已刪除。\n警示：${deleted.warning}` });
        }
        location.hash = '#/sales';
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
    isNew ? '新增銷貨單' : '儲存變更');
  const formEl = el('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      if (submitting) return;
      errorBox.style.display = 'none';

      const stockMap = {};
      for (const it of itemsRows) {
        if (!it.product_id) continue;
        if (it.product_type === 'set') {
          for (const c of it.componentsEditor.getComponentsWithStock()) {
            stockMap[c.component_product_id] = (
              qtyToMilli(Number(c.stock_qty ?? 0), '庫存')
              + Number(originalQtyByProduct.get(c.component_product_id) ?? 0)
            ) / 1000;
          }
        } else {
          stockMap[it.product_id] = (
            qtyToMilli(Number(it.stock_qty ?? 0), '庫存')
            + Number(originalQtyByProduct.get(Number(it.product_id)) ?? 0)
          ) / 1000;
        }
      }

      let formData;
      try {
        formData = {
          customer_id: Number(customerSelect.value),
          date: dateInput.value,
          due_date: dueDateInput.value || (isNew ? undefined : ''),
          tax_rate: Number(taxRateInput.value || 0),
          invoice_no: invoiceNoInput.value.trim() || null,
          invoice_date: invoiceDateInput.value || null,
          invoice_status: invoiceStatusSelect.value,
          note: noteInput.value.trim(),
          ...(!isNew && loadedUpdatedAt ? { expected_updated_at: loadedUpdatedAt } : {}),
          items: itemsRows.map((it) => ({
            product_id: Number(it.product_id),
            qty: Number(it.qty),
            price_unit: it.price_unit,
            unit_price_twd: resolveNetUnitPriceCents(it.unit_price_twd),
            ...(it.product_type === 'set'
              ? { components: it.componentsEditor.getComponents() } : {}),
          })),
        };
      } catch (err) {
        errorBox.textContent = err.message || '金額格式不正確';
        errorBox.style.display = 'block';
        return;
      }

      const validation = validateSaleForm(formData, stockMap);
      if (!validation.ok) {
        errorBox.textContent = '銷貨有誤：' + validation.errors.join('；');
        errorBox.style.display = 'block';
        return;
      }

      submitting = true;
      submitBtn.disabled = true;
      try {
        const saved = isNew
          ? await api.post('/api/sales', formData, { 'Idempotency-Key': idempotencyKey })
          : await api.put(`/api/sales/${params.id}`, formData);
        // E6：期間內有草稿對帳單時提示未定版。
        if (saved?.warnings?.length) {
          await alertDialog({ title: '草稿對帳單提示', message: saved.warnings.join('\n') });
        }
        location.hash = '#/sales';
      } catch (err) {
        errorBox.textContent = err.message || '儲存失敗';
        errorBox.style.display = 'block';
        submitting = false;
        submitBtn.disabled = false;
      }
    },
  },
    el('div', { class: 'section-header', style: { marginBottom: '20px' } },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
        el('h2', { class: 'section-title', style: { margin: 0 } }, isNew ? '新增銷貨單' : '編輯銷貨單'),
        el('span', { class: 'badge badge-sale' }, '銷貨'),
        el('span', { id: 'sale-doc-no', style: { fontSize: '13px', color: 'var(--muted)', marginLeft: '10px' } }, isNew ? '單號：自動生成' : '單號：—'),
      ),
      el('div', { style: { display: 'flex', gap: '8px' } },
        ...(!isNew ? [el('button', {
          type: 'button', class: 'btn btn-ghost',
          onclick: () => openDocPrint('sale', params.id),
        }, '列印出貨單')] : []),
        el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { location.hash = '#/sales'; } }, '← 返回列表')),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '基本資訊'),
      el('div', { class: 'form-row' },
        formGroup('客戶', customerSelect, { minWidth: '200px' }),
        formGroup('日期', dateInput),
        formGroup('到期日', el('div', {}, dueDateInput, dueHint)),
        formGroup('稅率', taxRateInput),
        formGroup('單價輸入模式', taxModeSelect),
      ),
      el('div', { class: 'form-row', style: { marginTop: '16px' } },
        formGroup('發票號碼（會計開立後回填）', invoiceNoInput),
        formGroup('發票日期', invoiceDateInput),
        formGroup('發票狀態', invoiceStatusSelect),
      ),
      el('div', { style: { marginTop: '16px' } },
        formGroup('備註', noteInput, { width: '100%' }),
      ),
    ),

    el('div', { class: 'form-section' },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', gap: '12px', flexWrap: 'wrap' } },
        el('h3', { class: 'form-section-title', style: { margin: 0, padding: 0, border: 'none' } }, '銷貨明細'),
        ...(canWrite() ? [el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => addItemRow() }, '+ 新增品項')] : []),
      ),
      el('div', { class: 'line-item-header' },
        el('span', {}, '商品'),
        el('span', {}, '數量'),
        el('span', {}, '單價 (TWD)'),
        el('span', {}, '單位'),
        el('span', { style: { textAlign: 'right' } }, '小計'),
        el('span', {}, ''),
      ),
      itemsContainer,
      totalsDisplay,
    ),

    errorBox,
    el('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '20px' } },
      deleteBtn,
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { location.hash = '#/sales'; } }, '取消'),
      ...(canWrite() ? [submitBtn] : []),
    ),
  );

  element.replaceChildren(formEl, ...(!isNew ? [
    paymentSection({ docType: 'sale', docId: params.id, kind: 'sale' }),
    attachmentSection({ docType: 'sale', docId: params.id }),
  ].filter(Boolean) : []));

  if (itemsRows.length === 0) addItemRow();

  if (!isNew) {
    try {
      const sale = await api.get(`/api/sales/${params.id}`);
      const h = sale.header || sale;
      loadedUpdatedAt = h.updated_at ?? null;
      customerSelect.value = h.customer_id;
      dateInput.value = h.date;
      dueDateInput.value = h.due_date || '';
      if (h.due_date_estimated) dueHint.textContent = '此到期日為遷移推算值，可逐單修改（留稽核）';
      taxRateInput.value = Number(h.tax_rate) === 0 ? '0' : '0.05';
      invoiceNoInput.value = h.invoice_no || '';
      invoiceDateInput.value = h.invoice_date || '';
      invoiceStatusSelect.value = h.invoice_status || 'not_issued';
      noteInput.value = h.note || '';
      const docNoEl = document.getElementById('sale-doc-no');
      if (docNoEl) docNoEl.textContent = `單號：${h.doc_no || '—'}`;

      // 以千分之一整數累加原單數量，避免 0.1 + 0.2 的浮點殘差。
      originalQtyByProduct.clear();
      for (const item of sale.items || []) {
        if (item.components?.length) {
          for (const c of item.components) {
            const milli = (qtyToMilli(Number(item.qty), '數量')
              * qtyToMilli(Number(c.qty_per_set), '每組用量')) / 1000;
            originalQtyByProduct.set(
              c.component_product_id,
              (originalQtyByProduct.get(c.component_product_id) ?? 0) + milli,
            );
          }
        } else {
          originalQtyByProduct.set(
            item.product_id,
            (originalQtyByProduct.get(item.product_id) ?? 0)
              + qtyToMilli(Number(item.qty), '數量'),
          );
        }
      }

      itemsContainer.replaceChildren();
      itemsRows.length = 0;
      for (const item of sale.items || []) {
        addItemRow(item);
      }
      updateTotals();
    } catch (err) {
      errorBox.textContent = `載入銷貨單失敗：${err.message}`;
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

export async function render(element, params) {
  if (params?.id === 'new') {
    return renderSaleForm(element, { ...params, id: null });
  }
  if (params?.id) {
    return renderSaleForm(element, params);
  }
  return renderSales(element, params);
}
// 商品庫存頁與商品詳情（spec §8.3）。
// 純函式 buildProductRows 可被 Node 測試直接匯入；render* 需瀏覽器環境（document/fetch）。
import { api } from '../lib/api.mjs';
import { el, twdMoney, unitCost, alertDialog, confirmDialog, partyOptionLabel } from '../lib/dom.mjs';
import { canWrite, isAdmin } from '../lib/role.mjs';
import { parseAmountOrThrow } from '../../shared/domain.mjs';
import { createSetComponentsEditor } from '../lib/set-components-editor.mjs';
import { createPager } from '../lib/pager.mjs';

/** set 套件是否尚未定義任何組成零件（純函式）。 */
export function isSetMissingComponents(product) {
  return Boolean(
    product
    && product.product_type === 'set'
    && (!Array.isArray(product.components) || product.components.length === 0),
  );
}

/** 建立商品列表 API 查詢字串（純函式）。 */
export function buildProductListQuery({
  q = '',
  material = '',
  low = false,
  includeInactive = false,
  sort = '',
  dir = '',
  page = '',
  page_size = '',
} = {}) {
  const qs = new URLSearchParams();
  if (q) qs.set('q', q);
  if (material) qs.set('material', material);
  if (low) qs.set('low', 'true');
  if (includeInactive) qs.set('includeInactive', 'true');
  if (sort) qs.set('sort', sort);
  if (dir) qs.set('dir', dir);
  if (page !== '' && page != null) qs.set('page', String(page));
  if (page_size !== '' && page_size != null) qs.set('page_size', String(page_size));
  return qs.toString();
}

/** 將 API 回傳的商品清單轉成表格列資料（純函式）。 */
export function buildProductRows(products, { sortBy = 'name', sortDir = 'asc' } = {}) {
  const rows = products.map((p) => {
    const stock = Number(p.stock_qty ?? 0);
    const safety = Number(p.safety_stock ?? 0);
    // 當 stock_qty 為 0 時，歸類為「缺貨」；低於安全點為「低庫存」
    const isOutOfStock = stock <= 0;
    const isLow = stock > 0 && stock < safety;
    return {
      id: p.id,
      sku: p.sku ?? '',
      barcode: p.barcode ?? '',
      name: p.name ?? '',
      spec: p.spec ?? '',
      material: p.material ?? '',
      stock_qty: stock,
      stockText: stock.toString(),
      avg_cost_milli: Number(p.avg_cost_milli ?? 0),
      safety_stock: safety,
      isLow: isLow,
      isOutOfStock: isOutOfStock,
      product_type: p.product_type ?? 'part',
      price_unit: p.price_unit ?? 'pcs',
      default_sale_price_twd: p.default_sale_price_twd ?? null,
      components: p.components ?? [],
      component_summary: p.component_summary ?? '',
      buildable_qty: p.buildable_qty ?? null,
      recent_purchase_price: p.recent_purchase_price ?? null,
      recent_sale_price: p.recent_sale_price ?? null,
      note: p.note ?? '',
      is_active: p.is_active ?? 1,
    };
  });

  if (sortBy) {
    rows.sort((a, b) => {
      const av = a[sortBy];
      const bv = b[sortBy];
      let cmp = 0;
      if (typeof av === 'number' && typeof bv === 'number') {
        cmp = av - bv;
      } else {
        cmp = String(av ?? '').localeCompare(String(bv ?? ''));
      }
      return sortDir === 'desc' ? -cmp : cmp;
    });
  }

  return rows;
}

/** 商品列表視圖。 */
export async function renderProducts(element, params) {
  const searchInput = el('input', {
    type: 'search',
    class: 'search-input',
    placeholder: '搜尋品名、規格、材質、SKU 或條碼…',
  });
  const materialSelect = el('select', { style: { minWidth: '140px' } });
  const lowCheckbox = el('input', { type: 'checkbox', id: 'low-stock-filter' });
  const inactiveCheckbox = el('input', { type: 'checkbox', id: 'inactive-filter' });
  const sortSelect = el('select', { style: { minWidth: '160px' } },
    el('option', { value: 'name:asc' }, '品名 A→Z'),
    el('option', { value: 'stock_qty:asc' }, '庫存 低→高'),
    el('option', { value: 'stock_qty:desc' }, '庫存 高→低'),
    el('option', { value: 'updated_at:desc' }, '最近異動 新→舊'),
    el('option', { value: 'updated_at:asc' }, '最近異動 舊→新'),
  );

  materialSelect.appendChild(el('option', { value: '' }, '全部材質'));
  for (const m of ['NBR', 'FKM', 'Silicone', 'EPDM', 'PU']) {
    materialSelect.appendChild(el('option', { value: m }, m));
  }

  const toolbar = el('div', { class: 'toolbar' },
    el('div', { class: 'toolbar-group' },
      el('label', { class: 'toolbar-label', for: 'product-search' }, '搜尋'),
      searchInput,
    ),
    el('div', { class: 'toolbar-group' },
      el('label', { class: 'toolbar-label' }, '材質'),
      materialSelect,
    ),
    el('div', { class: 'toolbar-group' },
      el('label', { class: 'toolbar-label' }, '排序'),
      sortSelect,
    ),
    el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '13px', color: 'var(--ink-soft)' } },
      lowCheckbox, '只看低於安全庫存',
    ),
    el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '13px', color: 'var(--ink-soft)' } },
      inactiveCheckbox, '顯示已停用',
    ),
    el('div', { class: 'toolbar-spacer' }),
    ...(canWrite() ? [el('button', {
      class: 'btn btn-primary',
      onclick: async () => { await addProduct(element); },
    }, '+ 新增商品')] : []),
  );
  searchInput.id = 'product-search';

  const tableWrap = el('div', { id: 'products-table-wrap' });
  let currentPage = 1;
  const pager = createPager((page) => { currentPage = page; load(); });
  element.replaceChildren(toolbar, tableWrap, pager.element);

  let products = [];
  const materials = new Set();

  async function load() {
    tableWrap.replaceChildren(el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')));
    try {
      const [sort, dir] = sortSelect.value.split(':');
      const q = buildProductListQuery({
        q: searchInput.value.trim(),
        material: materialSelect.value,
        low: lowCheckbox.checked,
        includeInactive: inactiveCheckbox.checked,
        sort,
        dir,
        page: currentPage,
        page_size: 50,
      });
      const pageResult = await api.getPage(`/api/products?${q}`);
      products = pageResult.rows;
      pager.update(pageResult.meta);
      for (const p of products) {
        if (p.material) materials.add(p.material);
      }
      for (const m of materials) {
        if (!Array.from(materialSelect.options).some((o) => o.value === m)) {
          materialSelect.appendChild(el('option', { value: m }, m));
        }
      }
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
    const rows = buildProductRows(products, { sortBy: null, sortDir: 'asc' });
    if (rows.length === 0) {
      tableWrap.replaceChildren(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '沒有符合的商品'),
          el('div', { class: 'empty-state-desc' }, '調整搜尋條件，或新增一筆商品。'),
        )
      );
      return;
    }

    const header = el('thead', {},
      el('tr', {},
        el('th', {}, '品名'),
        el('th', {}, 'SKU'),
        el('th', {}, '規格'),
        el('th', {}, '材質'),
        el('th', { class: 'numeric' }, '庫存'),
        el('th', { class: 'numeric' }, '平均成本 (TWD)'),
        el('th', { class: 'numeric' }, '安全庫存'),
        el('th', {}, '類型／組成'),
        el('th', { class: 'numeric' }, '預設售價 (TWD)'),
        el('th', { class: 'numeric' }, '最近進價 (TWD)'),
        el('th', { class: 'numeric' }, '最近售價 (TWD)'),
        el('th', {}, '操作'),
      )
    );

    const bodyRows = rows.map((row) => {
      const isActiveBtn = row.is_active
        ? el('button', { class: 'btn btn-danger btn-sm', onclick: () => toggleActive(row.id, false) }, '停用')
        : el('button', { class: 'btn btn-primary btn-sm', onclick: () => toggleActive(row.id, true) }, '啟用');
      const rowClass = row.isLow ? 'row-low' : '';
      const isSet = row.product_type === 'set';
      const stockCell = isSet
        ? el('td', { class: 'numeric', style: row.buildable_qty === 0 ? { color: 'var(--danger)', fontWeight: '700' } : {} },
          `可組 ${row.buildable_qty ?? 0} 組`)
        : row.isOutOfStock
          ? el('td', { class: 'numeric out-of-stock', style: { color: 'var(--danger)', fontWeight: '700' } }, '缺貨')
          : el('td', { class: 'numeric', style: row.isLow ? { color: 'var(--danger)', fontWeight: '700' } : {} }, row.stockText);
      return el('tr', { class: rowClass },
        el('td', { style: { fontWeight: '600' } }, row.name),
        el('td', { class: 'mono', style: { fontSize: '13px' } }, row.sku || '—'),
        el('td', { class: 'mono', style: { fontSize: '13px' } }, row.spec || '—'),
        el('td', {}, row.material ? el('span', { class: 'badge badge-muted' }, row.material) : '—'),
        stockCell,
        el('td', { class: 'numeric' }, isSet ? '—' : unitCost(row.avg_cost_milli)),
        el('td', { class: 'numeric' }, isSet ? '—' : row.safety_stock.toString()),
        el('td', {}, isSet
          ? el('span', {}, 'set 套件', row.component_summary
            ? el('span', { style: { display: 'block', fontSize: '12px', color: 'var(--muted)' } }, row.component_summary)
            : el('span', { style: { display: 'block', fontSize: '12px', color: 'var(--danger)' } }, '未定義組成'))
          : '零件（pcs）'),
        el('td', { class: 'numeric' }, row.default_sale_price_twd != null ? twdMoney(row.default_sale_price_twd) : '—'),
        el('td', { class: 'numeric' }, row.recent_purchase_price != null ? twdMoney(row.recent_purchase_price) : '—'),
        el('td', { class: 'numeric' }, row.recent_sale_price != null ? twdMoney(row.recent_sale_price) : '—'),
        el('td', {},
          el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            el('button', { class: 'btn btn-ghost btn-sm', onclick: () => { location.hash = `#/products/${row.id}`; } }, '詳情'),
            ...(canWrite() ? [isActiveBtn] : [])
          )
        )
      );
    });

    tableWrap.replaceChildren(
      el('div', { class: 'table-wrap' },
        el('table', {}, header, el('tbody', {}, ...bodyRows))
      )
    );
  }

  async function toggleActive(id, isActive) {
    try {
      await api.put(`/api/products/${id}`, { is_active: isActive ? 1 : 0 });
      await load();
    } catch (err) {
      await alertDialog({ title: '操作失敗', message: err.message || '操作失敗', tone: 'error' });
    }
  }

  async function addProduct(container) {
    const nameInput = el('input', { placeholder: '例如：油封 / O-Ring' });
    const specInput = el('input', { placeholder: '例如：27*35*5（可選常用或自行輸入）', list: 'spec-presets' });
    const specDatalist = el('datalist', { id: 'spec-presets' },
      ...['UN','O-Ring','Y-Ring','Dust Seal','Piston Seal','Wiper Seal','Gasket','V-Seal','X-Ring','Back-up Ring','油封','防塵封','活塞封'].map((v) => el('option', { value: v }))
    );
    const materialInput = el('input', { placeholder: '例如：NBR / FKM' });
    const skuInput = el('input', { placeholder: '留空自動產生；自訂請用 3–32 字元英數與連字號，例如 OR-001' });
    const barcodeInput = el('input', { placeholder: '可選，例如 471000000001' });
    const typeSelect = el('select', {},
      el('option', { value: 'part' }, '零件（pcs，進貨與庫存）'),
      el('option', { value: 'set' }, 'set 套件（組，賣組扣零件）')
    );
    const defaultPriceInput = el('input', { type: 'text', placeholder: '預設售價 TWD（選填，每個／每組）' });
    const componentsEditor = createSetComponentsEditor([]);
    const componentsField = formField('set 組成', componentsEditor.element);
    function syncTypeField() {
      const isSet = typeSelect.value === 'set';
      componentsField.style.display = isSet ? '' : 'none';
      safetyField.style.display = isSet ? 'none' : '';
    }
    typeSelect.addEventListener('change', syncTypeField);
    const safetyInput = el('input', { type: 'number', min: '0', placeholder: '0' });
    const safetyField = formField('安全庫存', safetyInput);

    const dlg = el('div', { class: 'modal-overlay', onclick: (e) => { if (e.target === dlg) dlg.remove(); } },
      el('div', { class: 'modal' },
        el('div', { class: 'modal-header' },
          el('h3', { class: 'modal-title' }, '新增商品'),
        ),
        el('div', { class: 'modal-body' },
          el('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
            formField('品名 *', nameInput),
            formField('SKU（留空自動產生）', skuInput),
            formField('條碼', barcodeInput),
            formField('規格（常用可選，也可自行輸入）', el('div', {}, specInput, specDatalist)),
            formField('材質', materialInput),
            formField('商品類型', typeSelect),
            componentsField,
            formField('預設售價 (TWD)', defaultPriceInput),
            safetyField,
          )
        ),
        el('div', { class: 'modal-footer' },
          el('button', { class: 'btn btn-ghost', onclick: () => dlg.remove() }, '取消'),
          el('button', { class: 'btn btn-primary', onclick: async () => {
            try {
              const isSet = typeSelect.value === 'set';
              const components = isSet ? componentsEditor.getComponents() : [];
              if (isSet && components.length === 0) {
                await alertDialog({ title: '新增失敗', message: 'set 套件請至少設定一個組成零件。', tone: 'error' });
                return;
              }
              await api.post('/api/products', {
                name: nameInput.value,
                sku: skuInput.value,
                barcode: barcodeInput.value,
                spec: specInput.value,
                material: materialInput.value,
                product_type: typeSelect.value,
                components,
                default_sale_price_twd: defaultPriceInput.value.trim() === ''
                  ? null : parseAmountOrThrow(defaultPriceInput.value.trim(), '預設售價'),
                safety_stock: Number(safetyInput.value) || 0,
              });
              dlg.remove();
              await load();
            } catch (err) {
              await alertDialog({ title: '新增失敗', message: err.message || '新增失敗', tone: 'error' });
            }
          } }, '新增商品'),
        )
      )
    );
    document.body.appendChild(dlg);
    syncTypeField();
    nameInput.focus();
  }

  function formField(label, input) {
    return el('div', { class: 'form-field' }, el('label', {}, label), input);
  }

  let searchTimer = null;
  const reloadFromFirstPage = () => { currentPage = 1; load(); };
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(reloadFromFirstPage, 150);
  });
  materialSelect.addEventListener('change', reloadFromFirstPage);
  sortSelect.addEventListener('change', reloadFromFirstPage);
  lowCheckbox.addEventListener('change', reloadFromFirstPage);
  inactiveCheckbox.addEventListener('change', reloadFromFirstPage);

  await load();
}

/** 商品詳情視圖：四區塊（基本資料、批次庫存、歷史進價、歷史售價）。 */
export async function renderProductDetail(element, params) {
  const id = Number(params.id);
  element.replaceChildren(
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…'))
  );

  try {
    const product = await api.get(`/api/products/${id}`);
    const history = await api.get(`/api/products/${id}/history`);
    const [customers, customerPrices] = await Promise.all([
      api.get('/api/customers?includeInactive=true').catch(() => []),
      api.get(`/api/customer-prices?product_id=${id}`).catch(() => []),
    ]);
    const isSet = product.product_type === 'set';

    const activeBadge = product.is_active
      ? el('span', { class: 'badge badge-ok' }, '啟用中')
      : el('span', { class: 'badge badge-muted' }, '已停用');
    const defaultPriceValue = el('span', {},
      product.default_sale_price_twd != null ? twdMoney(product.default_sale_price_twd) : '未設定');
    const componentSummaryValue = el('span', {},
      product.component_summary
        ? product.component_summary
        : el('span', { style: { color: 'var(--danger)', fontWeight: '600' } }, '未定義組成'));
    const buildableQtyValue = el('span', {
      style: (product.buildable_qty ?? 0) === 0 ? { color: 'var(--danger)' } : {},
    }, `${product.buildable_qty ?? 0} 組`);

    element.replaceChildren(
      el('div', { class: 'section' },
        el('div', { class: 'section-header' },
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
            el('h2', { class: 'section-title', style: { margin: 0 } }, product.name),
            activeBadge,
          ),
          el('button', { class: 'btn btn-ghost', onclick: () => { location.hash = '#/products'; } }, '← 返回列表'),
        ),
        el('div', { class: 'card card-pad' },
          el('div', { class: 'detail-grid' },
            detailItem('品名', product.name),
            detailItem('SKU', product.sku, true),
            detailItem('條碼', product.barcode, true),
            detailItem('規格', product.spec),
            detailItem('材質', product.material),
            detailItem('商品類型', isSet ? 'set 套件（每組）' : '零件（pcs，每個）'),
            ...(isSet
              ? [detailItem('組成', componentSummaryValue),
                 detailItem('目前可組數', buildableQtyValue, true)]
              : []),
            detailItem('預設售價 (TWD)', defaultPriceValue, true),
            ...(isSet ? [] : [
              detailItem('安全庫存', String(product.safety_stock ?? 0), true),
              detailItem('目前庫存', String(product.stock_qty ?? 0), true, Number(product.stock_qty ?? 0) < Number(product.safety_stock ?? 0)),
            ]),
            ...(isSet ? [] : [detailItem('移動平均成本 (TWD)',
              el('span', { 'data-tooltip': '公式：(當前庫存 × 當前平均成本 + 新進貨數量 × 新進貨單成本) / 新庫存總量', class: 'mono' },
                unitCost(product.avg_cost_milli)
              ),
            )]),
          )
        ),

        ...(canWrite() ? [maintenanceSection(product, customers, customerPrices, {
          onDefaultPriceChange: (cents) => {
            product.default_sale_price_twd = cents;
            defaultPriceValue.textContent = cents != null ? twdMoney(cents) : '未設定';
          },
          onComponentsChange: (components, summary, buildableQty) => {
            product.components = components;
            product.component_summary = summary;
            product.buildable_qty = buildableQty ?? 0;
            componentSummaryValue.replaceChildren(summary
              ? document.createTextNode(summary)
              : el('span', { style: { color: 'var(--danger)', fontWeight: '600' } }, '未定義組成'));
            buildableQtyValue.textContent = `${product.buildable_qty} 組`;
            buildableQtyValue.style.color = product.buildable_qty === 0 ? 'var(--danger)' : '';
          },
        })] : []),

        sectionWithTable('歷史進價',
          ['日期', '供應商', '數量', '單價 (TWD)', '到岸單位成本 (TWD/個)'],
          [...(history.purchases ?? [])].reverse().map((p) => [
            p.date,
            p.supplier_name,
            { text: `${p.qty} (${p.price_unit})`, numeric: true },
            { text: p.unit_price_twd == null ? '—' : twdMoney(p.unit_price_twd), numeric: true },
            { text: unitCost(p.unit_cost_milli), numeric: true },
          ]),
          '尚無進貨紀錄。'
        ),

        sectionWithTable('歷史售價',
          ['日期', '客戶', '數量', '單價 (TWD)', '毛利'],
          [...(history.sales ?? [])].reverse().map((s) => [
            s.date,
            s.customer_name,
            { text: `${s.qty} (${s.price_unit})`, numeric: true },
            { text: twdMoney(s.unit_price_twd), numeric: true },
            { text: s.profit_cents == null ? '—' : twdMoney(s.profit_cents), numeric: true },
          ]),
          '尚無銷貨紀錄。'
        ),
        // 低12：set 組成出貨與直接銷貨分列並標示語意，避免誤讀銷量。
        sectionWithTable(
          isSet ? '組成零件出貨（經 set 銷貨）' : '經 set 組成出貨',
          ['日期', '單號', '客戶', isSet ? '組成零件' : '所屬 set', '組數', '出貨量', '成本 (TWD)'],
          [...(history.component_sales ?? [])].reverse().map((c) => [
            c.date,
            c.doc_no,
            c.customer_name,
            isSet ? c.component_name : c.set_product_name,
            { text: String(c.set_qty), numeric: true },
            { text: String(c.qty), numeric: true },
            { text: c.cost_twd == null ? '—' : twdMoney(c.cost_twd), numeric: true },
          ]),
          history.semantics_note || '尚無經 set 組成出貨紀錄。',
        ),
        sectionWithTable('期初與盤點調整',
          ['日期', '單號', '原因', '數量變化', '單位成本', '備註'],
          [...(history.adjustments ?? [])].reverse().map((a) => [
            a.date, a.doc_no, a.reason,
            { text: a.qty_delta > 0 ? `+${a.qty_delta}` : String(a.qty_delta), numeric: true },
            a.unit_cost_milli == null ? '依當時平均成本' : unitCost(a.unit_cost_milli),
            a.note || '—',
          ]),
          '尚無庫存調整紀錄。'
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
        el('button', { class: 'btn btn-ghost', onclick: () => { location.hash = '#/products'; } }, '← 返回列表'),
      ),
    );
  }
}

/** 商品維護：預設售價、set 組成、客戶別價格（SET-2/SET-9）。成功後局部更新，不整頁重繪。 */
function maintenanceSection(product, customers, customerPrices, { onDefaultPriceChange = () => {}, onComponentsChange = () => {} } = {}) {
  const isSet = product.product_type === 'set';
  const centsToInput = (cents) => (cents == null ? '' : String(Number(cents) / 100));
  const defaultPriceInput = el('input', {
    type: 'text', placeholder: '預設售價 TWD（留空清除）',
    value: centsToInput(product.default_sale_price_twd), style: { width: '200px' },
  });
  const editor = isSet ? createSetComponentsEditor(product.components ?? []) : null;
  if (editor) editor.refreshWarnings(1);

  const statusEl = el('span', { role: 'status', style: { fontSize: '12px', color: 'var(--ok, #1b7f4b)' } });
  let statusTimer = null;
  function showStatus(message) {
    statusEl.textContent = message;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { statusEl.textContent = ''; }, 4000);
  }

  const missingWarning = isSet
    ? el('div', { class: 'field-error', style: { display: 'none' } },
      'set 套件尚未設定組成零件，請於下方新增至少一個零件後儲存。')
    : null;
  function syncComponentWarning() {
    if (!missingWarning) return;
    const components = editor.getComponents().filter((c) => c.qty_per_set > 0);
    missingWarning.style.display = isSetMissingComponents({ product_type: 'set', components }) ? 'block' : 'none';
  }
  if (editor) {
    editor.element.addEventListener('input', syncComponentWarning);
    editor.element.addEventListener('click', syncComponentWarning);
    syncComponentWarning();
  }

  const customerSelect = el('select', { style: { minWidth: '180px' }, disabled: customers.length === 0 },
    ...(customers.length > 0
      ? customers.map((c) => el('option', { value: String(c.id) }, partyOptionLabel(c)))
      : [el('option', { value: '' }, '尚無客戶，請先建立客戶')]));
  const customerPriceInput = el('input', {
    type: 'text', placeholder: `售價 TWD（${isSet ? '每組' : '每個'}）`, style: { width: '180px' },
  });
  const _now = new Date();
  const effectiveInput = el('input', {
    type: 'date', 'aria-label': '價格生效日期', style: { width: '160px' },
    value: `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`,
  });
  const priceNoteInput = el('input', {
    type: 'text', placeholder: '變更備註（選填）', style: { width: '180px' },
  });
  const historyWrap = el('div', {});
  async function reloadHistory() {
    try {
      const rows = await api.get(`/api/customer-prices/history?product_id=${product.id}`);
      const actionLabel = { create: '新增', update: '修改', delete: '刪除（結束生效）', migration: '遷移起點' };
      historyWrap.replaceChildren(
        el('div', { style: { fontWeight: '600', margin: '14px 0 8px' } }, '價格歷史（不可刪除）'),
        rows.length
          ? el('div', { class: 'table-wrap' }, el('table', {},
            el('thead', {}, el('tr', {},
              el('th', {}, '客戶'), el('th', {}, '動作'),
              el('th', { class: 'numeric' }, '舊價'), el('th', { class: 'numeric' }, '新價'),
              el('th', {}, '生效日'), el('th', {}, '變更者'), el('th', {}, '變更時間'),
              el('th', {}, '備註'))),
            el('tbody', {}, ...rows.map((r) => el('tr', {},
              el('td', {}, r.customer_name ?? `#${r.customer_id}`),
              el('td', {}, actionLabel[r.action] ?? r.action),
              el('td', { class: 'numeric' }, r.old_price_twd == null ? '—' : twdMoney(r.old_price_twd)),
              el('td', { class: 'numeric' }, r.new_price_twd == null ? '—' : twdMoney(r.new_price_twd)),
              el('td', {}, r.effective_from),
              el('td', {}, r.changed_by_name ?? '系統／遷移'),
              el('td', {}, String(r.changed_at ?? '').replace('T', ' ').slice(0, 19)),
              el('td', {}, r.note ?? '—'))))))
          : el('div', { style: { fontSize: '13px', color: 'var(--muted)' } }, '尚無價格歷史。'),
      );
    } catch {
      historyWrap.replaceChildren();
    }
  }

  let prices = [...customerPrices];

  async function run(action, failTitle, successMessage) {
    try {
      await action();
      if (successMessage) showStatus(successMessage);
      return true;
    } catch (err) {
      await alertDialog({ title: failTitle, message: err.message || failTitle, tone: 'error' });
      return false;
    }
  }

  const pricesWrap = el('div', {});

  async function reloadPrices() {
    try {
      prices = await api.get(`/api/customer-prices?product_id=${product.id}`);
    } catch {
      // 重新查詢失敗時保留原本畫面
    }
    renderPriceTable();
    reloadHistory();
  }

  function renderPriceTable() {
    if (prices.length === 0) {
      pricesWrap.replaceChildren(
        el('div', { style: { fontSize: '13px', color: 'var(--muted)' } }, '尚未設定客戶別價格，銷貨帶入預設售價。'),
      );
      return;
    }
    const rows = prices.map((row) => el('tr', {},
      el('td', {}, row.customer_name),
      el('td', { class: 'numeric' }, twdMoney(row.price_twd)),
      el('td', {}, row.effective_from ?? '—'),
      el('td', {}, row.note ?? '—'),
      el('td', {}, ...(isAdmin() ? [el('button', {
        class: 'btn btn-danger btn-sm',
        onclick: async () => {
          const ok = await confirmDialog({
            title: '刪除客戶別價格',
            message: `刪除「${row.customer_name}」對此商品的客戶別價格？`,
            confirmText: '確認刪除', danger: true,
          });
          if (!ok) return;
          await run(async () => {
            await api.del(`/api/customer-prices/${row.id}`);
            await reloadPrices();
          }, '刪除失敗', '已刪除客戶別價格');
        },
      }, '刪除')] : [])))); // 客價刪除限管理者
    pricesWrap.replaceChildren(
      el('div', { class: 'table-wrap' }, el('table', {},
        el('thead', {}, el('tr', {},
          el('th', {}, '客戶'), el('th', { class: 'numeric' }, '售價 (TWD)'),
          el('th', {}, '生效日'), el('th', {}, '備註'), el('th', {}, '操作'))),
        el('tbody', {}, ...rows))),
    );
  }
  renderPriceTable();
  reloadHistory();

  return el('section', { class: 'section' },
    el('div', { class: 'section-header' },
      el('h3', { class: 'section-title' }, '售價與組成維護'),
      statusEl),
    el('div', { class: 'card card-pad', style: { display: 'flex', flexDirection: 'column', gap: '16px' } },
      missingWarning,
      el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
        el('span', { style: { fontWeight: '600' } }, '預設售價'),
        defaultPriceInput,
        el('button', {
          class: 'btn btn-primary btn-sm',
          onclick: async () => {
            await run(async () => {
              const cents = defaultPriceInput.value.trim() === ''
                ? null : parseAmountOrThrow(defaultPriceInput.value.trim(), '預設售價');
              await api.put(`/api/products/${product.id}`, { default_sale_price_twd: cents });
              onDefaultPriceChange(cents);
            }, '儲存失敗', '已儲存預設售價');
          },
        }, '儲存預設售價'),
      ),
      ...(isSet ? [
        editor.element,
        el('div', {},
          el('button', {
            class: 'btn btn-primary btn-sm',
            onclick: async () => {
              await run(async () => {
                await api.put(`/api/products/${product.id}`, {
                  components: editor.getComponents(),
                });
                const updated = await api.get(`/api/products/${product.id}`);
                onComponentsChange(updated.components ?? [], updated.component_summary ?? '', updated.buildable_qty ?? 0);
                syncComponentWarning();
              }, '儲存組成失敗', '已儲存 set 組成');
            },
          }, '儲存 set 組成'),
          el('span', { style: { marginLeft: '10px', fontSize: '12px', color: 'var(--muted)' } },
            '修改組成不影響已開立銷貨單的快照'),
        ),
      ] : []),
      el('div', {},
        el('div', { style: { fontWeight: '600', marginBottom: '8px' } },
          `客戶別價格（${isSet ? '每組' : '每個'}，銷貨依單據日帶生效價；可設未來生效日預告調價）`),
        pricesWrap,
        el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginTop: '10px' } },
          customerSelect,
          customerPriceInput,
          effectiveInput,
          priceNoteInput,
          el('button', {
            class: 'btn btn-primary btn-sm',
            disabled: customers.length === 0,
            onclick: async () => {
              await run(async () => {
                if (!customerSelect.value) throw new Error('請先建立客戶');
                await api.post('/api/customer-prices', {
                  customer_id: Number(customerSelect.value),
                  product_id: product.id,
                  price_twd: parseAmountOrThrow(customerPriceInput.value.trim(), '客戶別售價'),
                  effective_from: effectiveInput.value || undefined,
                  note: priceNoteInput.value.trim() || undefined,
                });
                customerPriceInput.value = '';
                priceNoteInput.value = '';
                await reloadPrices();
              }, '儲存客戶別價格失敗', '已儲存客戶別價格');
            },
          }, '新增／更新客戶別價格'),
        ),
        historyWrap,
      ),
    ),
  );
}

function detailItem(label, value, mono = false, danger = false) {
  return el('div', { class: 'detail-item' },
    el('div', { class: 'detail-label' }, label),
    el('div', {
      class: `detail-value ${mono ? 'mono' : ''}`.trim(),
      style: danger ? { color: 'var(--danger)' } : {},
    }, value ?? '—'),
  );
}

function sectionWithTable(title, headers, rows, emptyText) {
  const section = el('section', { class: 'section' },
    el('div', { class: 'section-header' },
      el('h3', { class: 'section-title' }, title),
    )
  );

  if (!rows || rows.length === 0) {
    section.appendChild(
      el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, emptyText))
    );
    return section;
  }

  section.appendChild(
    el('div', { class: 'table-wrap' },
      el('table', {},
        el('thead', {},
          el('tr', {}, ...headers.map((h, i) => {
            const isNum = typeof rows[0]?.[i] === 'object' && rows[0][i]?.numeric;
            return el('th', { class: isNum ? 'numeric' : '' }, h);
          }))
        ),
        el('tbody', {},
          ...rows.map((row) => el('tr', {},
            ...row.map((cell) => {
              if (cell && typeof cell === 'object') {
                return el('td', { class: cell.numeric ? 'numeric' : '' }, cell.text);
              }
              return el('td', {}, cell ?? '—');
            })
          ))
        )
      )
    )
  );
  return section;
}

export async function render(element, params) {
  if (params?.id) {
    return renderProductDetail(element, params);
  }
  return renderProducts(element, params);
}

// 商品庫存頁與商品詳情（spec §8.3）。
// 純函式 buildProductRows 可被 Node 測試直接匯入；render* 需瀏覽器環境（document/fetch）。
import { api } from '../lib/api.mjs';
import { el, money, mount } from '../lib/dom.mjs';

/** 將 API 回傳的商品清單轉成表格列資料（純函式）。 */
export function buildProductRows(products, { sortBy = 'name', sortDir = 'asc' } = {}) {
  const rows = products.map((p) => {
    const stock = Number(p.stock_qty ?? 0);
    const safety = Number(p.safety_stock ?? 0);
    return {
      id: p.id,
      name: p.name ?? '',
      spec: p.spec ?? '',
      material: p.material ?? '',
      stock_qty: stock,
      stockText: stock.toString(),
      safety_stock: safety,
      isLow: stock < safety,
      recent_purchase_price: p.recent_purchase_price ?? null,
      recent_sale_price: p.recent_sale_price ?? null,
      note: p.note ?? '',
      is_active: p.is_active ?? 1,
    };
  });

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

  return rows;
}

/** 商品列表視圖。 */
export async function renderProducts(element, params) {
  const searchInput = el('input', {
    placeholder: '搜尋品名／規格／材質',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '260px' },
  });
  const materialSelect = el('select', {
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '160px' },
  });
  const lowCheckbox = el('input', { type: 'checkbox' });
  const lowLabel = el('label', { style: { marginLeft: '6px', fontSize: '14px' } }, '只看低於安全庫存');
  const inactiveCheckbox = el('input', { type: 'checkbox' });
  const inactiveLabel = el('label', { style: { marginLeft: '6px', fontSize: '14px' } }, '顯示已停用');

  materialSelect.appendChild(el('option', { value: '' }, '全部材質'));
  for (const m of ['NBR', 'FKM', 'Silicone', 'EPDM', 'PU']) {
    materialSelect.appendChild(el('option', { value: m }, m));
  }

  const toolbar = el('div', {
    style: { display: 'flex', gap: '12px', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap' },
  },
    el('span', { style: { fontSize: '14px', color: '#6b6b6b' } }, '搜尋：'),
    searchInput,
    el('span', { style: { fontSize: '14px', color: '#6b6b6b' } }, '材質：'),
    materialSelect,
    lowCheckbox,
    lowLabel,
    inactiveCheckbox,
    inactiveLabel,
    el('button', {
      class: 'btn btn-primary',
      onclick: async () => { await addProduct(element); },
    }, '+ 新增商品'),
  );

  const tableWrap = el('div', { id: 'products-table-wrap' });

  element.replaceChildren(
    el('h2', {}, '商品庫存'),
    toolbar,
    tableWrap,
  );

  let products = [];
  let materials = new Set();

  async function load() {
    try {
      const qs = inactiveCheckbox.checked ? '?includeInactive=true' : '';
      products = await api.get(`/api/products${qs}`);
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
        el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入失敗：${err.message}`)
      );
    }
  }

  function renderTable() {
    let filtered = products.filter((p) => {
      const q = searchInput.value.toLowerCase();
      const matchQ = !q ||
        String(p.name ?? '').toLowerCase().includes(q) ||
        String(p.spec ?? '').toLowerCase().includes(q) ||
        String(p.material ?? '').toLowerCase().includes(q);
      const matchM = !materialSelect.value || p.material === materialSelect.value;
      const matchLow = !lowCheckbox.checked || Number(p.stock_qty ?? 0) < Number(p.safety_stock ?? 0);
      return matchQ && matchM && matchLow;
    });

    const rows = buildProductRows(filtered, { sortBy: 'name', sortDir: 'asc' });

    const header = el('thead', {},
      el('tr', {},
        el('th', {}, '品名'),
        el('th', {}, '規格'),
        el('th', {}, '材質'),
        el('th', { class: 'numeric' }, '庫存'),
        el('th', { class: 'numeric' }, '安全庫存'),
        el('th', { class: 'numeric' }, '最近進價(CNY)'),
        el('th', { class: 'numeric' }, '最近售價(TWD)'),
        el('th', {}, '備註'),
        el('th', {}, '操作'),
      )
    );

    const bodyRows = rows.map((row) => {
      const isActiveBtn = row.is_active
        ? el('button', { class: 'btn btn-danger', onclick: () => toggleActive(row.id, false) }, '停用')
        : el('button', { class: 'btn btn-primary', onclick: () => toggleActive(row.id, true) }, '啟用');

      return el('tr', { class: row.isLow ? 'row-48' : '', style: { background: row.isLow ? '#fdecec' : undefined } },
        el('td', {}, row.name),
        el('td', {}, row.spec),
        el('td', {}, row.material),
        el('td', { class: 'numeric' }, row.stockText),
        el('td', { class: 'numeric' }, row.safety_stock.toString()),
        el('td', { class: 'numeric' }, row.recent_purchase_price != null ? money(row.recent_purchase_price) : '—'),
        el('td', { class: 'numeric' }, row.recent_sale_price != null ? money(row.recent_sale_price) : '—'),
        el('td', {}, row.note),
        el('td', {},
          el('button', { class: 'btn btn-ghost', onclick: () => { location.hash = `#/products/${row.id}`; } }, '詳情'),
          ' ',
          isActiveBtn,
        )
      );
    });

    const tbody = el('tbody', {}, ...bodyRows);
    tableWrap.replaceChildren(el('table', {}, header, tbody));
  }

  async function toggleActive(id, isActive) {
    try {
      await api.put(`/api/products/${id}`, { is_active: isActive ? 1 : 0 });
      await load();
    } catch (err) {
      alert(err.message || '操作失敗');
    }
  }

  async function addProduct(container) {
    // 簡易新增：彈出表單
    const nameInput = el('input', { placeholder: '品名', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px' } });
    const specInput = el('input', { placeholder: '規格（如 UN 27*35*5）', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px' } });
    const materialInput = el('input', { placeholder: '如 NBR / FKM', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px' } });
    const priceUnitSelect = el('select', { style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px' } },
      el('option', { value: 'pcs' }, 'pcs'),
      el('option', { value: '100pcs' }, '100pcs')
    );
    const safetyInput = el('input', { type: 'number', placeholder: '安全庫存', style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px' } });

    const dlg = el('div', {
      style: { position: 'fixed', top: '0', left: '0', right: '0', bottom: '0', background: 'rgba(0,0,0,0.3)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: '1000' },
    },
      el('div', { style: { background: '#ffffff', padding: '24px', borderRadius: '8px', minWidth: '360px' } },
        el('h3', { style: { margin: '0 0 16px 0', fontSize: '20px' } }, '新增商品'),
        el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
          el('label', {}, '品名'), nameInput,
          el('label', {}, '規格'), specInput,
          el('label', {}, '材質'), materialInput,
          el('label', {}, '計價單位'), priceUnitSelect,
          el('label', {}, '安全庫存'), safetyInput,
          el('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '8px' } },
            el('button', { class: 'btn btn-ghost', onclick: () => dlg.remove() }, '取消'),
            el('button', { class: 'btn btn-primary', onclick: async () => {
              try {
                await api.post('/api/products', {
                  name: nameInput.value,
                  spec: specInput.value,
                  material: materialInput.value,
                  price_unit: priceUnitSelect.value,
                  safety_stock: Number(safetyInput.value) || 0,
                });
                dlg.remove();
                await load();
              } catch (err) {
                alert(err.message || '新增失敗');
              }
            } }, '新增'),
          )
        )
      )
    );
    document.body.appendChild(dlg);
  }

  searchInput.addEventListener('input', renderTable);
  materialSelect.addEventListener('change', renderTable);
  lowCheckbox.addEventListener('change', renderTable);
  inactiveCheckbox.addEventListener('change', load);

  await load();
}

/** 商品詳情視圖：四區塊（基本資料、批次庫存、歷史進價、歷史售價）。 */
export async function renderProductDetail(element, params) {
  const id = Number(params.id);
  element.replaceChildren(
    el('h2', {}, '商品詳情'),
    el('p', {}, '載入中…'),
  );

  try {
    const product = await api.get(`/api/products/${id}`);
    const history = await api.get(`/api/products/${id}/history`);

    element.replaceChildren(
      el('h2', {}, product.name),
      el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px', marginBottom: '24px' } },
        el('div', {}, el('div', { style: { fontSize: '12px', color: '#6b6b6b' } }, '品名'), el('div', {}, product.name)),
        el('div', {}, el('div', { style: { fontSize: '12px', color: '#6b6b6b' } }, '規格'), el('div', {}, product.spec)),
        el('div', {}, el('div', { style: { fontSize: '12px', color: '#6b6b6b' } }, '材質'), el('div', {}, product.material)),
        el('div', {}, el('div', { style: { fontSize: '12px', color: '#6b6b6b' } }, '計價單位'), el('div', {}, product.price_unit)),
        el('div', {}, el('div', { style: { fontSize: '12px', color: '#6b6b6b' } }, '安全庫存'), el('div', {}, product.safety_stock)),
        el('div', {}, el('div', { style: { fontSize: '12px', color: '#6b6b6b' } }, '目前庫存'), el('div', {}, product.stock_qty ?? 0)),
      ),
      el('h3', { style: { marginTop: '0', fontSize: '18px' } }, '批次庫存'),
      el('table', {},
        el('thead', {},
          el('tr', {},
            el('th', {}, '進貨日期'),
            el('th', { class: 'numeric' }, '進入數量'),
            el('th', { class: 'numeric' }, '剩餘數量'),
            el('th', { class: 'numeric' }, '單位成本'),
            el('th', { class: 'numeric' }, '匯率'),
          )
        ),
        el('tbody', {},
          ...(history.lots ?? []).map((lot) => el('tr', {},
            el('td', {}, lot.received_date),
            el('td', { class: 'numeric' }, lot.qty_in),
            el('td', { class: 'numeric' }, lot.qty_remaining),
            el('td', { class: 'numeric' }, money(lot.unit_cost_twd)),
            el('td', { class: 'numeric' }, lot.exchange_rate?.toFixed(2) ?? '—'),
          ))
        )
      ),
      el('h3', { style: { marginTop: '24px', fontSize: '18px' } }, '歷史進價'),
      el('table', {},
        el('thead', {},
          el('tr', {},
            el('th', {}, '日期'),
            el('th', {}, '供應商'),
            el('th', { class: 'numeric' }, '數量'),
            el('th', { class: 'numeric' }, '單價（CNY）'),
            el('th', { class: 'numeric' }, '匯率'),
          )
        ),
        el('tbody', {},
          ...(history.purchases ?? []).map((p) => el('tr', {},
            el('td', {}, p.date),
            el('td', {}, p.supplier_name),
            el('td', { class: 'numeric' }, `${p.qty} (${p.price_unit})`),
            el('td', { class: 'numeric' }, money(p.unit_price_cny)),
            el('td', { class: 'numeric' }, p.exchange_rate?.toFixed(2) ?? '—'),
          ))
        )
      ),
      el('h3', { style: { marginTop: '24px', fontSize: '18px' } }, '歷史售價'),
      el('table', {},
        el('thead', {},
          el('tr', {},
            el('th', {}, '日期'),
            el('th', {}, '客戶'),
            el('th', { class: 'numeric' }, '數量'),
            el('th', { class: 'numeric' }, '單價（TWD）'),
            el('th', { class: 'numeric' }, '毛利'),
          )
        ),
        el('tbody', {},
          ...(history.sales ?? []).map((s) => el('tr', {},
            el('td', {}, s.date),
            el('td', {}, s.customer_name),
            el('td', { class: 'numeric' }, `${s.qty} (${s.price_unit})`),
            el('td', { class: 'numeric' }, money(s.unit_price_twd)),
            el('td', { class: 'numeric' }, money(s.profit_cents)),
          ))
        )
      ),
      el('button', { class: 'btn btn-ghost', onclick: () => { location.hash = '#/products'; } }, '← 回列表'),
    );
  } catch (err) {
    element.replaceChildren(
      el('h2', {}, '商品詳情'),
      el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入失敗：${err.message}`),
      el('button', { class: 'btn btn-ghost', onclick: () => { location.hash = '#/products'; } }, '← 回列表'),
    );
  }
}

export async function render(element, params) {
  if (params?.id) {
    return renderProductDetail(element, params);
  }
  return renderProducts(element, params);
}

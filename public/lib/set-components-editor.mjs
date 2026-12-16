// Sprint 7：set 組成編輯器（商品主檔維護＋銷貨明細臨時調整共用）。
// 每列：零件搜尋選取（僅 part）＋每組用量＋庫存/不足警示。
import { el } from './dom.mjs';
import { createProductPicker } from './product-picker.mjs';

/**
 * @param {Array} initial [{component_product_id, component_name, component_spec,
 *   component_sku, component_stock_qty, qty_per_set}]
 * @param {{ onChange?: () => void }} opts
 * @returns {{ element, getComponents, setComponents, refreshWarnings }}
 */
export function createSetComponentsEditor(initial = [], { onChange = () => {} } = {}) {
  const rowsWrap = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } });
  const rows = [];
  let qtySets = 1;

  function refreshWarnings() {
    for (const row of rows) {
      const stock = row.product?.stock_qty ?? row.stock_qty;
      const per = Number(row.qtyInput.value);
      if (stock == null || !(per > 0)) {
        row.hint.textContent = stock == null ? '' : `庫存 ${stock} 個`;
        row.hint.style.color = 'var(--muted)';
        continue;
      }
      const need = Math.round(qtySets * per * 1000) / 1000;
      const buildable = Math.floor(Number(stock) / per);
      if (need > Number(stock)) {
        row.hint.textContent = `庫存 ${stock} 個，需要 ${need} 個，不足（可組 ${buildable} 組）`;
        row.hint.style.color = 'var(--danger)';
      } else {
        row.hint.textContent = `庫存 ${stock} 個，需要 ${need} 個（可組 ${buildable} 組）`;
        row.hint.style.color = 'var(--muted)';
      }
    }
  }

  function addRow(component = {}) {
    const picker = createProductPicker({
      productType: 'part',
      onSelect: (product) => {
        row.product = product;
        row.component_product_id = product?.id ?? '';
        row.stock_qty = product?.stock_qty ?? null;
        refreshWarnings();
        onChange();
      },
    });
    const qtyInput = el('input', {
      type: 'number', min: '0.001', step: '0.001', placeholder: '每組用量',
      style: { width: '110px' }, 'aria-label': '每組用量',
    });
    const hint = el('span', { style: { fontSize: '11px', color: 'var(--muted)' } });
    const row = {
      product: null,
      component_product_id: component.component_product_id ?? '',
      stock_qty: component.component_stock_qty ?? null,
      qtyInput,
      hint,
      element: null,
    };
    const removeBtn = el('button', {
      type: 'button', class: 'btn btn-danger btn-sm',
      onclick: () => {
        row.element.remove();
        const idx = rows.indexOf(row);
        if (idx >= 0) rows.splice(idx, 1);
        onChange();
      },
    }, '移除');
    row.element = el('div', {
      style: { display: 'flex', gap: '8px', alignItems: 'flex-start', flexWrap: 'wrap' },
    },
      el('div', { style: { flex: '1 1 220px' } }, picker.container, hint),
      qtyInput,
      removeBtn,
    );
    if (component.component_product_id) {
      const product = {
        id: component.component_product_id,
        name: component.component_name || `零件 #${component.component_product_id}`,
        spec: component.component_spec ?? null,
        sku: component.component_sku ?? null,
        stock_qty: component.component_stock_qty ?? null,
        product_type: 'part',
      };
      picker.setProduct(product);
      row.product = product;
    }
    if (component.qty_per_set != null) qtyInput.value = component.qty_per_set;
    qtyInput.addEventListener('input', () => { refreshWarnings(); onChange(); });
    rows.push(row);
    rowsWrap.appendChild(row.element);
    refreshWarnings();
    return row;
  }

  const addBtn = el('button', {
    type: 'button', class: 'btn btn-ghost btn-sm',
    onclick: () => { addRow(); onChange(); },
  }, '+ 新增組成零件');

  const element = el('div', {
    style: {
      border: '1px solid var(--border, #ddd)', borderRadius: '8px',
      padding: '10px', display: 'flex', flexDirection: 'column', gap: '8px',
    },
  },
    el('div', { style: { fontSize: '12px', color: 'var(--muted)' } },
      'set 組成（零件 × 每組用量）；賣組時依此扣零件庫存'),
    rowsWrap,
    addBtn,
  );

  for (const component of initial) addRow(component);

  return {
    element,
    getComponents() {
      return rows
        .filter((row) => row.component_product_id)
        .map((row) => ({
          component_product_id: Number(row.component_product_id),
          qty_per_set: Number(row.qtyInput.value),
        }));
    },
    getComponentsWithStock() {
      return rows
        .filter((row) => row.component_product_id)
        .map((row) => ({
          component_product_id: Number(row.component_product_id),
          qty_per_set: Number(row.qtyInput.value),
          stock_qty: row.product?.stock_qty ?? row.stock_qty ?? null,
        }));
    },
    setComponents(components) {
      rows.length = 0;
      rowsWrap.replaceChildren();
      for (const component of components ?? []) addRow(component);
      refreshWarnings();
    },
    refreshWarnings(nextQtySets) {
      if (nextQtySets != null && Number(nextQtySets) > 0) qtySets = Number(nextQtySets);
      refreshWarnings();
    },
  };
}

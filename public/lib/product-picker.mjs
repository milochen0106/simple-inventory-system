// D6：商品搜尋選取（輸入關鍵字即時查詢，候選上限 20 筆，不全載入商品）。
import { api } from './api.mjs';
import { el } from './dom.mjs';

export function productLabel(p) {
  if (!p) return '';
  const parts = [p.name];
  if (p.spec) parts.push(`（${p.spec}）`);
  if (p.sku) parts.push(`[${p.sku}]`);
  if (p.product_type === 'set') {
    parts.push(`[set${p.buildable_qty != null ? `，可組 ${p.buildable_qty} 組` : ''}]`);
  }
  return parts.join(' ');
}

/**
 * @param {{ includeInactive?: boolean, productType?: string, filter?: (product: object) => boolean, onSelect?: (product: object|null) => void }} opts
 * 回傳 { container, getProduct, setProduct, setProductType, setFilter }。
 */
export function createProductPicker({
  includeInactive = false, productType = '', filter = null, onSelect = () => {},
} = {}) {
  const container = el('div', { class: 'searchable-select' });
  const input = el('input', {
    type: 'search',
    class: 'searchable-select-input',
    placeholder: '搜尋品名、規格、SKU 或條碼…',
    autocomplete: 'off',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-label': '搜尋並選擇商品',
  });
  const menu = el('div', { class: 'searchable-select-menu', role: 'listbox', hidden: true });
  container.appendChild(input);
  container.appendChild(menu);

  let selected = null;
  let timer = null;
  let requestSeq = 0;
  let activeProductType = productType || '';
  let activeFilter = typeof filter === 'function' ? filter : null;

  function closeMenu() {
    menu.hidden = true;
    input.setAttribute('aria-expanded', 'false');
  }

  function choose(product) {
    selected = product;
    input.value = productLabel(product);
    closeMenu();
    onSelect(product);
  }

  async function search(keyword) {
    const seq = ++requestSeq;
    const qs = new URLSearchParams({ page: '1', page_size: '20' });
    if (keyword) qs.set('q', keyword);
    if (includeInactive) qs.set('includeInactive', 'true');
    if (activeProductType) qs.set('product_type', activeProductType);
    try {
      const page = await api.getPage(`/api/products?${qs.toString()}`);
      if (seq !== requestSeq) return;
      const rows = activeFilter ? page.rows.filter(activeFilter) : page.rows;
      menu.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      if (rows.length === 0) {
        menu.replaceChildren(el('div', { class: 'searchable-select-empty' }, '沒有符合的商品'));
        return;
      }
      menu.replaceChildren(...rows.map((p) => el('button', {
        type: 'button',
        class: `searchable-select-option${selected?.id === p.id ? ' is-selected' : ''}`,
        role: 'option',
        onmousedown: (e) => e.preventDefault(),
        onclick: () => choose(p),
      }, productLabel(p))));
    } catch {
      if (seq !== requestSeq) return;
      menu.hidden = false;
      menu.replaceChildren(el('div', { class: 'searchable-select-empty' }, '搜尋失敗，請重試'));
    }
  }

  input.addEventListener('input', () => {
    // 改動文字即視為未選取，避免送出與畫面不一致的商品。
    if (selected && input.value !== productLabel(selected)) {
      selected = null;
      onSelect(null);
    }
    clearTimeout(timer);
    timer = setTimeout(() => search(input.value.trim()), 200);
  });
  input.addEventListener('focus', () => {
    if (!selected) search(input.value.trim());
  });
  input.addEventListener('blur', () => setTimeout(closeMenu, 120));

  return {
    container,
    getProduct: () => selected,
    setProduct(product) {
      selected = product || null;
      input.value = product ? productLabel(product) : '';
    },
    /** 動態切換查詢的商品類型（例如進貨退貨只允許零件 part），下次搜尋即生效。 */
    setProductType(type) {
      activeProductType = type || '';
      requestSeq += 1;
    },
    /** 動態切換候選過濾函式（傳 null 清除）。 */
    setFilter(fn) {
      activeFilter = typeof fn === 'function' ? fn : null;
      requestSeq += 1;
    },
  };
}

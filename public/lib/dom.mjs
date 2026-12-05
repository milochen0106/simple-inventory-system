// DOM 共用工具。模組頂層不引用 document（僅在函式內使用），
// 以便 Node 測試可匯入純函式部分。

import { fmtMoney, fmtTwdMoney } from '../../shared/domain.mjs';

/** 建立元素：el('div', { class: 'box' }, el('span', 'text'))。 */
export function el(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') {
      element.className = value;
    } else if (key === 'style' && typeof value === 'object') {
      Object.assign(element.style, value);
    } else if (key.startsWith('on') && typeof value === 'function') {
      element.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value == null || value === false) {
      // skip
    } else {
      element.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    if (child == null) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      element.appendChild(document.createTextNode(String(child)));
    } else if (Array.isArray(child)) {
      for (const c of child) {
        if (c != null) element.appendChild(c);
      }
    } else {
      element.appendChild(child);
    }
  }
  return element;
}

/** 解析 location.hash：#/products/12 → { view: 'products', id: '12' }。空白 → dashboard。 */
export function parseHash(hash) {
  const h = (hash || '').replace(/^#/, '');
  if (!h || h === '/') return { view: 'dashboard', id: null };
  const parts = h.split('/').filter((p) => p !== '');
  const view = parts[0] || 'dashboard';
  const id = parts.length > 1 ? parts[1] : null;
  return { view, id };
}

/** 金額格式化：分 → '1,200.00'。 */
export function money(cents) {
  return fmtMoney(cents);
}

/** 新臺幣金額格式化：分 → 'NT$1,200'（無小數）。 */
export function twdMoney(cents) {
  return `NT$${fmtTwdMoney(cents)}`;
}

/** 將元素的內容清空後掛入新內容。 */
export function mount(element, ...children) {
  element.replaceChildren(...children);
}

/** 可搜尋的下拉選單：container 內含搜尋輸入框與 select，輸入時過濾選項。 */
export function createSearchableSelect(placeholder, ...options) {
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
    if (select.selectedIndex >= 0) {
      const cur = allOptions[select.selectedIndex];
      if (cur.style.display === 'none') {
        const firstVisible = allOptions.find((o) => o.style.display !== 'none');
        if (firstVisible) select.value = firstVisible.value;
      }
    }
  }

  searchInput.addEventListener('input', filter);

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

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

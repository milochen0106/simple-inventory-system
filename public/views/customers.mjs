// 佔位視圖：客戶
import { el } from '../lib/dom.mjs';

export function render(element, params) {
  element.replaceChildren(
    el('h2', {}, '客戶'),
    el('p', {}, '客戶主檔與應收對帳（功能開發中）'),
  );
}

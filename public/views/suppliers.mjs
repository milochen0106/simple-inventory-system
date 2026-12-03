// 佔位視圖：供應商
import { el } from '../lib/dom.mjs';

export function render(element, params) {
  element.replaceChildren(
    el('h2', {}, '供應商'),
    el('p', {}, '供應商主檔與應付對帳（功能開發中）'),
  );
}

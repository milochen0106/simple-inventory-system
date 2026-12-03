// 佔位視圖：月結帳單
import { el } from '../lib/dom.mjs';

export function render(element, params) {
  element.replaceChildren(
    el('h2', {}, '月結帳單'),
    el('p', {}, '對帳單預覽、開立與列印（功能開發中）'),
  );
}

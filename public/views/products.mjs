// 佔位視圖：商品庫存
import { el } from '../lib/dom.mjs';

export function render(element, params) {
  element.replaceChildren(
    el('h2', {}, '商品庫存'),
    el('p', {}, '商品主檔與庫存查詢（功能開發中）'),
  );
}

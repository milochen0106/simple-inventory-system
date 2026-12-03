// 佔位視圖：進貨紀錄
import { el } from '../lib/dom.mjs';

export function render(element, params) {
  element.replaceChildren(
    el('h2', {}, '進貨紀錄'),
    el('p', {}, '進貨單建立與查詢（功能開發中）'),
  );
}

// 佔位視圖：銷貨紀錄
import { el } from '../lib/dom.mjs';

export function render(element, params) {
  element.replaceChildren(
    el('h2', {}, '銷貨紀錄'),
    el('p', {}, '銷貨單建立與 FIFO 批次查詢（功能開發中）'),
  );
}

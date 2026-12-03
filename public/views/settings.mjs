// 佔位視圖：設定
import { el } from '../lib/dom.mjs';

export function render(element, params) {
  element.replaceChildren(
    el('h2', {}, '設定'),
    el('p', {}, '公司資料、匯率預設、備份與匯出（功能開發中）'),
  );
}

// 客戶頁（spec §8.6）。
import { renderParties } from './_party.js';

export async function render(element, params) {
  await renderParties('customer', element, params);
}

// 供應商頁（spec §8.6）。
import { renderParties } from './_party.js';

export async function render(element, params) {
  await renderParties('supplier', element, params);
}

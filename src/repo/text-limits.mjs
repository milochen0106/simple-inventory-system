// B-11 輸入上限：文字欄位與明細列數的後端上限（前端 maxlength 僅輔助，
// 後端為最終檢核）。超限回 400 中文錯誤，明示欄位與上限。
import { AppError } from '../errors.mjs';

export const MAX_NAME_LENGTH = 200;
export const MAX_NOTE_LENGTH = 2000;
export const MAX_ADDRESS_LENGTH = 500;
export const MAX_CONTACT_LENGTH = 100;
export const MAX_PHONE_LENGTH = 50;
export const MAX_SPEC_LENGTH = 200;
export const MAX_LABEL_LENGTH = 200;
export const MAX_CODE_LENGTH = 64;
export const MAX_ITEMS_PER_DOC = 500;

/** value 非空且字元數超過 max 時丟 400；null/undefined/空字串放行。 */
export function assertTextLength(value, label, max) {
  if (value == null) return;
  const text = String(value);
  if (text.length > max) {
    throw new AppError(
      `${label}不可超過 ${max} 字元（目前 ${text.length} 字元），請縮短後再送出。`,
      'BAD_REQUEST',
      { field: label, max_length: max, length: text.length },
    );
  }
}

/** 明細（或 set 組成）列數上限；非陣列交由原有驗證處理。 */
export function assertItemCount(items, label = '明細') {
  if (Array.isArray(items) && items.length > MAX_ITEMS_PER_DOC) {
    throw new AppError(
      `${label}不可超過 ${MAX_ITEMS_PER_DOC} 列（目前 ${items.length} 列），請拆分單據後再送出。`,
      'BAD_REQUEST',
      { max_items: MAX_ITEMS_PER_DOC, items: items.length },
    );
  }
}

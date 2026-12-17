// Batch3 C組共用護欄：停用主檔、數值上限/安全整數、LIKE 跳脫。
//
// 數值上限（業務寬鬆邊界，目的在擋失真而非限制正常交易）：
// - 數量（個/組，含調整量絕對值）≤ 1e9（千分位整數 1e12，安全整數內）
// - 單價/客戶別價/預設售價 ≤ 1e12 分（NT$1e10/單位）
// - 單一金額欄（關稅/運費/信用額度/付款金額）≤ 1e15 分（NT$1e13）
// - 單位成本 ≤ 1e15 毫分（NT$1e10/單位）
// - 單頭合計以 BigInt 累加且須為安全整數，否則拒絕（不存 REAL 失真值）。
import { AppError } from '../errors.mjs';

export const MAX_QTY = 1_000_000_000;
export const MAX_UNIT_PRICE_CENTS = 1_000_000_000_000;
export const MAX_MONEY_CENTS = 1_000_000_000_000_000;
export const MAX_UNIT_COST_MILLI = 1_000_000_000_000_000;

/** 整數金額欄位：須為安全整數且不超過上限（呼叫端已驗型別/正負時仍可重驗）。 */
export function assertMoneyBound(value, label, { max = MAX_MONEY_CENTS, field = null } = {}) {
  if (!Number.isSafeInteger(value) || Math.abs(value) > max) {
    throw new AppError(
      `${label}超出可處理範圍（須為安全整數且不超過 ${max}），請確認輸入。`,
      'BAD_REQUEST',
      field ? { [field]: value } : { value },
    );
  }
  return value;
}

export function assertQtyBound(value, label = '數量') {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_QTY) {
    throw new AppError(
      `${label}超出可處理範圍（不超過 ${MAX_QTY}），請確認輸入。`,
      'BAD_REQUEST',
      { qty: value },
    );
  }
  return value;
}

/** BigInt 累加金額列，回傳安全整數 number；超限丟 BAD_REQUEST。 */
export function sumMoney(values, label = '合計金額') {
  let total = 0n;
  for (const value of values) {
    if (!Number.isSafeInteger(value)) {
      throw new AppError(`${label}含非安全整數金額，無法建立單據。`, 'BAD_REQUEST', { value });
    }
    total += BigInt(value);
  }
  if (total > BigInt(Number.MAX_SAFE_INTEGER) || total < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new AppError(
      `${label}超過可精確處理的範圍，請拆分單據後再送出。`,
      'BAD_REQUEST',
      { total: total.toString() },
    );
  }
  return Number(total);
}

/** 中-1：停用往來對象不可建立新交易（歷史修正/連結退貨由呼叫端放行）。 */
export function assertPartyActive(party, kindLabel) {
  if (Number(party?.is_active ?? 1) !== 1) {
    throw new AppError(
      `${kindLabel}「${party?.name ?? party?.id}」已停用，不可建立新交易；如需交易請先重新啟用。`,
      'BAD_REQUEST',
      { party_id: party?.id, is_active: 0 },
    );
  }
}

/** 中-1：停用商品（含 set 組成零件）不可建立新交易。 */
export function assertProductActive(product) {
  if (Number(product?.is_active ?? 1) !== 1) {
    throw new AppError(
      `商品「${product?.name ?? product?.id}」已停用，不可建立新交易；如需交易請先重新啟用。`,
      'BAD_REQUEST',
      { product_id: product?.id, is_active: 0 },
    );
  }
}

/** 低7：LIKE 關鍵字跳脫（配合 escape '\\'），回傳含前後 % 的 pattern。 */
export function likePattern(keyword) {
  return `%${String(keyword).replace(/[\\%_]/g, '\\$&')}%`;
}

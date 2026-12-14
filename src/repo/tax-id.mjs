// T7：統一編號檢核（財政部邏輯乘數檢核碼）。
// 乘數 1,2,1,2,1,2,4,1；各位乘積取十位＋個位加總，總和能被 10 整除為有效。
// 第 7 碼為 7 時乘積 28 的數字和可取 10 或 1（差 9），故總和 ≡ 9 (mod 10) 亦有效。
import { AppError } from '../errors.mjs';

const MULTIPLIERS = [1, 2, 1, 2, 1, 2, 4, 1];

export function isValidTaxId(value) {
  if (typeof value !== 'string' || !/^\d{8}$/.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    const product = Number(value[i]) * MULTIPLIERS[i];
    sum += Math.floor(product / 10) + (product % 10);
  }
  if (sum % 10 === 0) return true;
  return value[6] === '7' && (sum + 1) % 10 === 0;
}

/**
 * 正規化統編：空白回 null（個人客戶允許不填）。
 * existing 提供且新值與既有相同（去空白後）時原樣放行，
 * 使既有不合規資料不阻擋其他欄位編輯（TAX-2）。
 */
export function normalizeTaxId(value, { existing = undefined } = {}) {
  if (value == null || String(value).trim() === '') return null;
  const taxId = String(value).trim();
  if (existing !== undefined && existing != null && taxId === String(existing).trim()) {
    return existing;
  }
  if (!isValidTaxId(taxId)) {
    throw new AppError(
      `統一編號「${taxId}」檢核不通過，請確認（須為 8 碼數字且檢核碼正確）。`,
      'BAD_REQUEST',
      { tax_id: taxId },
    );
  }
  return taxId;
}

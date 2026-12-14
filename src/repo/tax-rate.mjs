// D16：稅率受控白名單（台灣營業稅 5% / 零稅率免稅 0）。
import { AppError } from '../errors.mjs';

export const ALLOWED_TAX_RATES = [0, 0.05];

/**
 * 正規化稅率：只允許 0 或 0.05。
 * existingRate 提供時（編輯舊單），值與既有相同則原樣放行（D16-3 歷史不改寫）。
 */
export function normalizeTaxRate(value, { defaultRate = 0, existingRate = undefined } = {}) {
  const rate = value ?? defaultRate;
  if (existingRate !== undefined && Number(rate) === Number(existingRate)) return Number(existingRate);
  if (typeof rate !== 'number' || !Number.isFinite(rate) || !ALLOWED_TAX_RATES.includes(rate)) {
    throw new AppError(
      `稅率「${value}」不允許，僅可使用 0（零稅率／免稅）或 0.05（5%）。`,
      'BAD_REQUEST', { tax_rate: value, allowed: ALLOWED_TAX_RATES },
    );
  }
  return rate;
}

// 共用計算模組：金額、稅、分攤、帳務期間與數字解析。
//
// 這個檔案同時被 Node 伺服器與瀏覽器載入（瀏覽器路徑 /shared/domain.mjs），
// 因此：不得 import node:* 或碰觸 DOM、不得有副作用、不得修改傳入的物件。
//
// 單位約定：
//   - 金額帳（應收應付、單據金額、稅額、成本彙總）一律是台幣「分」整數。
//   - 單位成本（平均／到岸／銷退快照／set 組成本，Sprint 12 / M4）一律是
//     「毫分」整數：1 毫分 = 0.001 分 = NT$0.00001，欄位名以 _milli 結尾。
//     成本彙總時才 half-up 至分，避免低價品被整數分捨入放大。
//   - 所有日期一律是 'YYYY-MM-DD' 字串。
//   - 稅率以自然比例表示（5% → 0.05）。
import { AppError } from '../src/errors.mjs';

/**
 * 四捨五入（half up，遠離零）。負數以絕對值處理，與會計慣例一致。
 * @param {number} n
 * @returns {number} 整數
 */
export function roundHalfUp(n) {
  if (!Number.isFinite(n)) throw new AppError('「數值」不是有效數字');
  return n >= 0 ? Math.floor(n + 0.5) : -Math.floor(-n + 0.5);
}

// 科學記號最多展開到小數/整數 100 位；再大就明確丟錯，避免 BigInt 無界膨脹。
const MAX_DECIMAL_EXPONENT = 100;

/**
 * 把 number 轉成「最短十進位表示」的整數 × 10^-scale。
 * 例：1.005 → { digits: 1005n, scale: 3 }、1e-7 → { digits: 1n, scale: 7 }。
 * 科學記號會展開；超過 MAX_DECIMAL_EXPONENT 位則丟 AppError。
 * @param {number} value
 * @param {string} [label='數值']
 * @returns {{ digits: bigint, scale: number }}
 */
function toDecimal(value, label = '數值') {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AppError(`「${label}」不是有效數字`);
  }

  // String(number) 是 JS 的最短來回轉換字串，能還原使用者實際輸入的十進位值。
  let text = String(value);
  let sign = 1n;
  if (text[0] === '-') {
    sign = -1n;
    text = text.slice(1);
  } else if (text[0] === '+') {
    text = text.slice(1);
  }

  let exponent = 0;
  const eIndex = text.search(/[eE]/);
  if (eIndex !== -1) {
    exponent = Number(text.slice(eIndex + 1));
    if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_DECIMAL_EXPONENT) {
      throw new AppError(`「${label}」超出可精確處理的範圍`);
    }
    text = text.slice(0, eIndex);
  }

  const match = /^(\d+)(?:\.(\d*))?$/.exec(text);
  if (!match) throw new AppError(`「${label}」不是有效數字`);

  const intPart = match[1];
  const fracPart = match[2] ?? '';
  let digitsText = `${intPart}${fracPart}`;
  let scale = fracPart.length - exponent;
  if (scale < 0) {
    digitsText += '0'.repeat(-scale);
    scale = 0;
  }

  return { digits: sign * BigInt(digitsText), scale };
}

/**
 * 以最短十進位表示判斷小數位數（不使用浮點乘法）。
 * @param {number} value
 * @param {string} [label='數值']
 * @returns {number}
 */
export function decimalPlaces(value, label = '數值') {
  return toDecimal(value, label).scale;
}

/**
 * 數量轉成「千分之一」整數，供庫存精確累加與比較。
 * 超過 3 位小數一律丟 AppError；判定使用最短十進位字串，不經浮點乘法。
 * @param {number} value
 * @param {string} [label='數量']
 * @returns {number} 千分之一單位的安全整數
 */
export function qtyToMilli(value, label = '數量') {
  const decimal = toDecimal(value, label);
  if (decimal.scale > 3) {
    throw new AppError(`「${label}」最多只能有 3 位小數`);
  }
  return toSafeInteger(decimal.digits * 10n ** BigInt(3 - decimal.scale));
}

/** BigInt 有理數 half-up（.5 遠離零）。denominator 必須為正。 */
function halfUpDivide(numerator, denominator) {
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const quotient = abs / denominator;
  const remainder = abs % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

/** BigInt → number，超出安全整數範圍一律丟錯。 */
function toSafeInteger(value) {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new AppError('「數值」過大');
  return result;
}

/**
 * 精確乘法：a × b，結果以 half-up 取整。
 * 以兩數的最短十進位字串轉成 BigInt 有理數運算，不經過二進位浮點乘法。
 * 適合「匯率 × 金額（分）」這類必須與人工十進位計算一致的場景。
 * @param {number} a
 * @param {number} b
 * @returns {number} 整數
 */
export function mulHalfUp(a, b) {
  const left = toDecimal(a);
  const right = toDecimal(b);
  const numerator = left.digits * right.digits;
  const denominator = 10n ** BigInt(left.scale + right.scale);
  return toSafeInteger(halfUpDivide(numerator, denominator));
}

/**
 * 精確除法：a ÷ b，結果以 half-up 取整。除數不可為 0。
 * 適合「匯率換算」與「單位成本 = 總成本 ÷ 數量」。
 * @param {number} a
 * @param {number} b
 * @returns {number} 整數
 */
export function divHalfUp(a, b) {
  const left = toDecimal(a);
  const right = toDecimal(b);
  if (right.digits === 0n) throw new AppError('「除數」不是有效數字');
  let numerator = left.digits * 10n ** BigInt(right.scale);
  let denominator = right.digits * 10n ** BigInt(left.scale);
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  return toSafeInteger(halfUpDivide(numerator, denominator));
}

/** 精確 (a × b) ÷ divisor，最後才 half-up（避免先乘後除的二次捨入）。 */
export function mulDivHalfUp(a, b, divisor) {
  if (!Number.isSafeInteger(divisor) || divisor <= 0) {
    throw new AppError('「除數」不是有效數字');
  }
  const left = toDecimal(a);
  const right = toDecimal(b);
  const numerator = left.digits * right.digits;
  const denominator = 10n ** BigInt(left.scale + right.scale) * BigInt(divisor);
  return toSafeInteger(halfUpDivide(numerator, denominator));
}

/** 全形數字、小數點、逗號轉半形。 */
function toHalfWidth(str) {
  return str.replace(/[０-９．，]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

/**
 * 將已驗證的十進位字串精確轉成分（字串運算，避免二進位浮點誤差）。
 * 只保留小數前三位做 half-up 判斷，其餘位數不影響結果。
 * @param {string} s 符合 /^[+-]?(\d+(\.\d*)?|\.\d+)$/ 的字串
 * @returns {number} 分
 */
function decimalStringToCents(s) {
  let sign = 1;
  if (s[0] === '+' || s[0] === '-') {
    if (s[0] === '-') sign = -1;
    s = s.slice(1);
  }
  const [intPart, fracPart = ''] = s.split('.');
  const frac = `${fracPart}000`.slice(0, 3);
  let cents = Number(intPart || '0') * 100 + Number(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) cents += 1;
  if (!Number.isSafeInteger(cents)) throw new AppError('「數值」過大');
  return sign * cents;
}

/**
 * 解析使用者輸入的數字，回傳「分」整數。
 * 輸入值以自然單位表示（元／比例），結果乘以 100 並 half-up：0.05 → 5、1,200 → 120000。
 * 接受千分位逗號、全形數字、前後空白、NT$ / $ 前綴；不合法一律丟 AppError。
 * @param {string|number} input
 * @param {string} [label='數值'] 欄位名稱，用於錯誤訊息
 * @returns {number} 分
 */
export function parseAmountOrThrow(input, label = '數值') {
  const fail = () => {
    throw new AppError(`「${label}」不是有效數字`);
  };

  if (typeof input === 'number') {
    if (!Number.isFinite(input)) fail();
    // 不可用 input * 100：1.005 * 100 在二進位浮點是 100.4999…，會少 1 分。
    return mulHalfUp(input, 100);
  }
  if (typeof input !== 'string') fail();

  const cleaned = toHalfWidth(input).replace(/NT\$|\$|,|\s/g, '');
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(cleaned)) fail();
  return decimalStringToCents(cleaned);
}

/** parseAmountOrThrow 的別名，供「已確定要丟錯」的呼叫端使用。 */
export function parseAmount(input, label = '數值') {
  return parseAmountOrThrow(input, label);
}

/**
 * 單行金額（分）。Sprint 7：qty 依商品類型計——part 為個（pcs）、set 為組（set），
 * 單價皆為每單位售價，金額 = qty × 單價。100pcs 已移除。
 * @param {number} qty 數量（個或組，可為小數）
 * @param {number} unitPriceCents 單價（分/個或分/組）
 * @param {'pcs'|'set'} [priceUnit='pcs']
 * @returns {number} 分
 */
export function lineAmount(qty, unitPriceCents, priceUnit = 'pcs') {
  if (priceUnit !== 'pcs' && priceUnit !== 'set') {
    throw new AppError(`「計價單位」不支援：${priceUnit}（僅 pcs 或 set）`);
  }
  // 精確 qty × 單價，最後才 half-up：2.3 × 2995 = 6888.5 → 6889。
  return mulDivHalfUp(qty, unitPriceCents, 1);
}

/**
 * 由未稅金額計算稅額（分），對單據總額做 half-up。
 * @param {number} netCents
 * @param {number} rate 例：0.05
 * @returns {number} 分
 */
export function taxOf(netCents, rate) {
  // 精確十進位乘法：避免 0.03 這類匯率在二進位浮點下少算 1 分。
  return mulHalfUp(netCents, rate);
}

/**
 * 由含稅總額回推未稅金額（分）。
 * @param {number} grossCents
 * @param {number} rate 例：0.05
 * @returns {number} 分
 */
export function netFromGross(grossCents, rate) {
  if (!Number.isFinite(rate) || rate <= -1) {
    throw new AppError('「稅率」不是有效數字');
  }

  // rate = d ÷ 10^s，因此 gross ÷ (1 + rate) = gross × 10^s ÷ (10^s + d)。
  const gross = toDecimal(grossCents, '金額');
  const rateDecimal = toDecimal(rate, '稅率');
  const scaleFactor = 10n ** BigInt(rateDecimal.scale);
  const numerator = gross.digits * scaleFactor;
  const denominator = (10n ** BigInt(gross.scale)) * (scaleFactor + rateDecimal.digits);

  if (denominator <= 0n) throw new AppError('「稅率」不是有效數字');
  return toSafeInteger(halfUpDivide(numerator, denominator));
}

/**
 * 依各明細的 amountTwd 權重分攤 overheadCents，最後一項吸收尾差，總和必等於 overheadCents。
 * 全部權重為 0 時改為平均分攤（不得除以零）。空陣列回傳空陣列。
 * @param {{amountTwd:number}[]} items
 * @param {number} overheadCents 分
 * @returns {number[]} 各明細分攤到的分
 */
export function apportion(items, overheadCents) {
  const n = items.length;
  if (n === 0) return [];
  if (!Number.isSafeInteger(overheadCents)) {
    throw new AppError('「分攤金額」不是有效數字');
  }

  // 權重先轉成「共同小數位」的 BigInt 整數單位，總和也用 BigInt，
  // 避免 overhead × weight 超過 2^53 後失去精確度。
  const decimals = items.map((item) => {
    const weight = Number(item.amountTwd);
    if (!Number.isFinite(weight)) throw new AppError('「明細金額」不是有效數字');
    return toDecimal(weight, '明細金額');
  });
  const commonScale = Math.max(0, ...decimals.map((decimal) => decimal.scale));
  let units = decimals.map(
    (decimal) => decimal.digits * 10n ** BigInt(commonScale - decimal.scale),
  );
  let totalUnits = units.reduce((sum, unit) => sum + unit, 0n);

  // 讓分母保持正數；比例不變。
  if (totalUnits < 0n) {
    totalUnits = -totalUnits;
    units = units.map((unit) => -unit);
  }

  const overhead = BigInt(overheadCents);
  const useEqual = totalUnits === 0n;

  const parts = [];
  let allocated = 0n;
  for (let i = 0; i < n - 1; i++) {
    const part = useEqual
      ? halfUpDivide(overhead, BigInt(n))
      : halfUpDivide(overhead * units[i], totalUnits);
    parts.push(toSafeInteger(part));
    allocated += part;
  }
  // 最後一項吸收尾差，確保總和精確等於 overheadCents。
  parts.push(toSafeInteger(overhead - allocated));
  return parts;
}

/** 將年月日補零成 'YYYY-MM-DD'。 */
function isoDate(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * 回傳日期所屬的帳務期間（每月 26 日至次月 25 日）。
 * 以字串分量做年月加減，不經過 Date，避免時區位移。
 * @param {string} dateStr 'YYYY-MM-DD'
 * @returns {{start:string, end:string, label:string}}
 */
/**
 * 商品正規化鍵（D7）：(name, spec, material) 去重用的比較鍵。
 * 規則：去頭尾空白 → 全形轉半形（全形空白亦轉半形空白）→ 連續空白合併為一格
 * → 全小寫比對。原始值原樣儲存，不動。
 * @param {string|null|undefined} name
 * @param {string|null|undefined} spec
 * @param {string|null|undefined} material
 * @returns {string}
 */
export function normalizeProductKey(name, spec, material) {
  const part = (value) => String(value ?? '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return `${part(name)}\u0000${part(spec)}\u0000${part(material)}`;
}

export function periodFor(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).trim());
  if (!m) throw new AppError('「日期」格式不正確（需 YYYY-MM-DD）');
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  // 低6：真實日期驗證（含閏年），2026-02-31 不可跨月歸屬期間。
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (month < 1 || month > 12 || day < 1 || day > 31
    || probe.getUTCFullYear() !== year
    || probe.getUTCMonth() !== month - 1
    || probe.getUTCDate() !== day) {
    throw new AppError('「日期」不是有效日期');
  }

  let start;
  let end;
  if (day <= 25) {
    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;
    start = isoDate(prevYear, prevMonth, 26);
    end = isoDate(year, month, 25);
  } else {
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    start = isoDate(year, month, 26);
    end = isoDate(nextYear, nextMonth, 25);
  }
  return { start, end, label: `${end.slice(0, 7)} 月結` };
}

/** 金額顯示：分 → '1,200.00'（zh-TW 千分位、固定兩位小數）。 */
export function fmtMoney(cents) {
  if (!Number.isFinite(cents)) throw new AppError('「金額」不是有效數字');
  return (cents / 100).toLocaleString('zh-TW', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** 新臺幣金額顯示：分 → '1,200.00'（zh-TW 千分位、固定兩位小數，U1/L2）。 */
export function fmtTwdMoney(cents) {
  if (!Number.isFinite(cents)) throw new AppError('「金額」不是有效數字');
  return (cents / 100).toLocaleString('zh-TW', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** 1 分 = 1000 毫分（單位成本精度，M4）。 */
export const MILLI_PER_CENT = 1000;

/**
 * 由成本總額（分）與數量推單位成本（毫分），half-up 至毫分。
 * 例：總額 10125 分 ÷ 2 個 = 5062.5 分/個 → 5062500 毫分（精確保留，不先捨入至分）。
 * @param {number} totalCents 成本總額（分整數）
 * @param {number} qty 數量（可小數，> 0）
 * @returns {number} 毫分整數
 */
export function unitCostMilliFromTotal(totalCents, qty) {
  if (!Number.isSafeInteger(totalCents)) throw new AppError('「成本總額」不是有效數字');
  // totalCents × 1000 先以 BigInt 檢查安全範圍，再走 divHalfUp 精確除法。
  const scaled = BigInt(totalCents) * 1000n;
  if (scaled > BigInt(Number.MAX_SAFE_INTEGER) || scaled < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AppError('「成本總額」過大');
  }
  return divHalfUp(Number(scaled), qty);
}

/**
 * 數量 × 單位成本（毫分）→ 成本金額（分），彙總時 half-up 至分。
 * qty 先轉千分之一整數，BigInt 精確：分 = qtyMilli × unitMilli ÷ 10^6。
 * @param {number} qty 數量（可小數，最多 3 位）
 * @param {number} unitCostMilli 單位成本（毫分整數）
 * @returns {number} 分整數
 */
export function costCentsFromMilli(qty, unitCostMilli) {
  if (!Number.isSafeInteger(unitCostMilli)) throw new AppError('「單位成本」不是有效數字');
  const qtyMilli = BigInt(qtyToMilli(qty, '數量'));
  return toSafeInteger(halfUpDivide(qtyMilli * BigInt(unitCostMilli), 1000000n));
}

/** 毫分 → 分，half-up（彙總/比較用；單位成本本身不經此捨入儲存）。 */
export function milliToCentsHalfUp(milli) {
  if (!Number.isSafeInteger(milli)) throw new AppError('「單位成本」不是有效數字');
  return toSafeInteger(halfUpDivide(BigInt(milli), 1000n));
}

/**
 * 單位成本顯示：毫分 → NT$ 小數 4 位字串（不含 NT$ 前綴）。
 * 毫分本身是 NT$ 第 5 位小數，顯示時 half-up 至第 4 位：
 * 30000 毫分 → '0.3000'、5062500 毫分 → '50.6250'。
 */
export function fmtUnitCost(milli) {
  if (!Number.isSafeInteger(milli)) throw new AppError('「單位成本」不是有效數字');
  // NT$×10^4 = 毫分 ÷ 10，half-up。
  const scaled = halfUpDivide(BigInt(milli), 10n);
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const intPart = (abs / 10000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fracPart = String(abs % 10000n).padStart(4, '0');
  return `${negative ? '-' : ''}${intPart}.${fracPart}`;
}

/** 數量顯示：最多三位小數、不補尾零，例：100 → '100'、0.5 → '0.5'。 */
export function fmtQty(n) {
  if (!Number.isFinite(n)) throw new AppError('「數量」不是有效數字');
  return n.toLocaleString('zh-TW', { maximumFractionDigits: 3 });
}

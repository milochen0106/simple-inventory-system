// B-15 並發編輯樂觀鎖：以單據 updated_at 為版本 token。
// 編輯表單載入時記下 header.updated_at，儲存時帶 expected_updated_at；
// 若期間已被他人（或另一分頁/收款）修改，版本不符回 409 VERSION_CONFLICT，
// 不得 last-write-wins 靜默覆寫。未帶版本者（舊客戶端、內部路徑）放行，
// 維持向後相容；前端編輯表單一律帶版本。
import { AppError } from '../errors.mjs';

/**
 * 版本比對：expected 未提供（null/空字串）放行；提供且與目前
 * updated_at 不同 → 409，details 附目前版本供前端提示重新載入。
 */
export function assertExpectedVersion(header, data, label = '單據') {
  const expected = data?.expected_updated_at;
  if (expected == null || expected === '') return;
  if (String(expected) !== String(header.updated_at)) {
    throw new AppError(
      `${label} ${header.doc_no ?? ''} 已被其他操作修改（版本已更新），`
      + '為避免覆寫他人變更，請重新載入後再編輯。',
      'CONFLICT',
      {
        code: 'VERSION_CONFLICT',
        id: header.id,
        expected_updated_at: expected,
        current_updated_at: header.updated_at,
      },
    );
  }
}

/**
 * 下一個 updated_at：保證嚴格大於前一版本。nowIso 僅毫秒精度，
 * 同毫秒連續編輯若版本不變，樂觀鎖會誤判未修改；故至少 +1ms。
 */
export function nextUpdatedAt(previous) {
  const prevMs = Date.parse(previous ?? '');
  const nowMs = Date.now();
  const nextMs = Number.isFinite(prevMs) ? Math.max(nowMs, prevMs + 1) : nowMs;
  return new Date(nextMs).toISOString();
}

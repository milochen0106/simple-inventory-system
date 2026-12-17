// 單據附件區（Sprint 11 F5）：進貨/銷貨/退貨單共用。
// reader 完全看不到：canWrite() 為 false 時不渲染、不發任何附件 API 請求。
// admin/operator 可上傳（PDF/JPG/PNG、單檔 10 MB）與下載；刪除僅 admin 顯示。
import { api } from './api.mjs';
import { el, alertDialog, confirmDialog, fmtTaipeiTime } from './dom.mjs';
import { canWrite, isAdmin } from './role.mjs';

const ENDPOINTS = { purchase: 'purchases', sale: 'sales', return: 'returns' };

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/** 附件區元件；docType: purchase|sale|return。reader 回傳 null（完全不可見）。 */
export function attachmentSection({ docType, docId }) {
  if (!canWrite()) return null;
  const endpoint = ENDPOINTS[docType];
  const body = el('div', {}, '載入中…');
  const wrap = el('div', { class: 'form-section no-print' },
    el('h3', { class: 'form-section-title' }, '單據附件'),
    body);

  async function load() {
    try {
      const rows = await api.get(`/api/${endpoint}/${docId}/attachments`);
      render(rows);
    } catch (err) {
      body.replaceChildren(el('div', { class: 'field-error' }, `載入附件失敗：${err.message}`));
    }
  }

  function render(rows) {
    const errorBox = el('div', { class: 'field-error', style: { display: 'none' } });
    const fileInput = el('input', {
      type: 'file',
      accept: '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png',
      'aria-label': '選擇附件檔案（PDF、JPG、PNG，單檔上限 10 MB）',
    });
    // 冪等鍵：選檔時產生，失敗重試沿用（同檔重送不重複建立）；換檔才換鍵。
    let uploadKey = null;
    fileInput.addEventListener('change', () => { uploadKey = crypto.randomUUID(); });
    const uploadBtn = el('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      onclick: async () => {
        const file = fileInput.files?.[0];
        errorBox.style.display = 'none';
        if (!file) {
          errorBox.textContent = '請先選擇要上傳的檔案（PDF、JPG、PNG，單檔上限 10 MB）。';
          errorBox.style.display = 'block';
          return;
        }
        uploadBtn.disabled = true;
        fileInput.disabled = true;
        uploadKey ??= crypto.randomUUID();
        try {
          const res = await fetch(`/api/${endpoint}/${docId}/attachments`, {
            method: 'POST',
            headers: {
              'Content-Type': file.type || 'application/octet-stream',
              'X-Filename': encodeURIComponent(file.name),
              'Idempotency-Key': uploadKey,
            },
            body: file,
          });
          const result = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(result.error || '上傳失敗');
          await load();
        } catch (err) {
          errorBox.textContent = err.message || '上傳失敗';
          errorBox.style.display = 'block';
          uploadBtn.disabled = false;
          fileInput.disabled = false;
        }
      },
    }, '上傳附件');

    const list = rows.length
      ? el('div', { class: 'table-wrap' }, el('table', {},
        el('thead', {}, el('tr', {},
          el('th', {}, '檔名'), el('th', {}, '大小'), el('th', {}, '上傳者'),
          el('th', {}, '上傳時間'), el('th', {}, ''))),
        el('tbody', {}, ...rows.map((row) => el('tr', {},
          el('td', {}, row.original_name),
          el('td', {}, formatFileSize(row.size_bytes)),
          el('td', {}, row.uploaded_by_name || '—'),
          el('td', {}, fmtTaipeiTime(row.created_at)),
          el('td', { style: { whiteSpace: 'nowrap' } },
            el('a', {
              class: 'btn btn-ghost btn-sm',
              href: `/api/attachments/${row.id}/download`,
              download: row.original_name,
            }, '下載'),
            ...(isAdmin() ? [el('button', {
              type: 'button',
              class: 'btn btn-danger btn-sm',
              style: { marginLeft: '6px' },
              onclick: async () => {
                const ok = await confirmDialog({
                  title: '刪除附件',
                  message: `確定要刪除附件「${row.original_name}」嗎？刪除會留稽核紀錄，檔案將一併移除。`,
                  confirmText: '確認刪除',
                  danger: true,
                });
                if (!ok) return;
                try {
                  const deleted = await api.del(`/api/attachments/${row.id}`);
                  await load();
                  if (deleted?.warning) {
                    await alertDialog({
                      title: '刪除附件',
                      message: `附件紀錄已刪除。\n警示：${deleted.warning}`,
                    });
                  }
                } catch (err) {
                  errorBox.textContent = err.message || '刪除失敗';
                  errorBox.style.display = 'block';
                }
              },
            }, '刪除')] : [])))))))
      : el('div', { style: { color: 'var(--muted)', fontSize: '13px' } },
        '尚無附件。可上傳發票掃描、簽收單、報價單等（PDF、JPG、PNG，單檔上限 10 MB）。');

    body.replaceChildren(
      list,
      el('div', {
        style: {
          display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginTop: '12px',
        },
      }, fileInput, uploadBtn),
      errorBox,
    );
  }

  load();
  return wrap;
}

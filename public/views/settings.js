// 設定頁（spec §8：公司資料、備份、重建）。
import { api } from '../lib/api.mjs';
import { el, confirmDialog, alertDialog, fmtTaipeiTime } from '../lib/dom.mjs';
import { canWrite, isAdmin } from '../lib/role.mjs';
import { taxRateSelect } from './_payments.js';

export async function render(element, params) {
  // D1：變更密碼
  const currentPwInput = el('input', { type: 'password', autocomplete: 'current-password', placeholder: '目前密碼' });
  const newPwInput = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '新密碼（至少 8 字元）' });
  const confirmPwInput = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '再輸入一次新密碼' });
  const pwMsg = el('span', { style: { fontSize: '13px', color: 'var(--primary)', display: 'none' } }, '');

  // D1：使用者管理（限管理者）與工作階段
  const usersWrap = el('div', { id: 'users-wrap' },
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')),
  );
  const sessionsWrap = el('div', { id: 'sessions-wrap' },
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')),
  );
  const newUsernameInput = el('input', { type: 'text', placeholder: '使用者名稱' });
  const newUserPwInput = el('input', { type: 'password', placeholder: '密碼（至少 8 字元）' });
  const newUserRoleSelect = el('select', {},
    el('option', { value: 'operator' }, '操作者'),
    el('option', { value: 'reader' }, '唯讀'),
    el('option', { value: 'admin' }, '管理者'),
  );

  element.replaceChildren(
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')),
  );

  // 載入設定與目前使用者（D1：決定顯示哪些管理功能）。
  let settings = {};
  let me = null;
  try {
    settings = (await api.get('/api/settings')) || {};
    me = (await api.get('/api/auth/me'))?.user ?? null;
  } catch (err) {
    element.replaceChildren(
      el('div', { class: 'empty-state' },
        el('div', { class: 'empty-state-title' }, '載入設定失敗'),
        el('div', { class: 'empty-state-desc' }, err.message),
      )
    );
    return;
  }

  let periodClose = { closed_through: null, default_through: '' };
  try { periodClose = await api.get('/api/settings/period-close'); } catch { /* 狀態載入失敗不擋設定頁 */ }
  const closeStatusText = el('span', { style: { fontSize: '14px', fontWeight: '600' } },
    periodClose.closed_through ? `已關帳至 ${periodClose.closed_through}（含當日以前單據不可建/改/刪）` : '尚未關帳');
  const closeThroughInput = el('input', { type: 'date', value: periodClose.default_through || '', 'aria-label': '關帳至日期' });
  const reopenReasonInput = el('input', { type: 'text', placeholder: '解鎖原因（必填，將寫入稽核）', style: { minWidth: '260px' } });

  const companyNameInput = el('input', { type: 'text', value: settings.company_name || '', placeholder: '例如：〇〇企業行' });
  const companyTaxIdInput = el('input', { type: 'text', value: settings.company_tax_id || '', placeholder: '8 碼統編' });
  const companyPhoneInput = el('input', { type: 'text', value: settings.company_phone || '', placeholder: '聯絡電話' });
  const companyAddressInput = el('input', { type: 'text', value: settings.company_address || '', placeholder: '公司地址' });
  const defaultTaxRateInput = taxRateSelect(settings.default_tax_rate || '0.05');
  const autoBackupCheckbox = el('input', { type: 'checkbox' });
  autoBackupCheckbox.checked = settings.auto_backup_enabled !== '0';
  const backupDirInput = el('input', { type: 'text', value: settings.backup_dir || 'backups', placeholder: 'backups' });
  const backupSecondaryInput = el('input', { type: 'text', value: settings.backup_secondary_dir || '', placeholder: '選填：外接硬碟或雲端同步資料夾路徑' });
  const backupKeepInput = el('input', { type: 'number', value: settings.backup_keep || '30', min: '1', max: '365' });

  const backupDirDisplay = el('span', { class: 'mono', style: { fontSize: '13px' } }, settings.backup_dir_resolved || settings.backup_dir || 'backups');
  const backupSecondaryDisplay = el('span', { class: 'mono', style: { fontSize: '13px' } }, settings.backup_secondary_dir_resolved || '（未設定）');
  const secondaryWarn = el('p', {
    style: {
      fontSize: '13px', color: 'var(--danger)', fontWeight: '600', margin: '0 0 16px 0',
      display: settings.backup_secondary_dir ? 'none' : 'block',
    },
  }, '⚠ 尚未設定次要（異地）備份目錄：電腦損壞或被勒索時備份會一起遺失。請設定外接硬碟或雲端同步資料夾路徑，並按「儲存設定」。');
  const lastBackupDisplay = el('span', { class: 'text-muted', style: { fontSize: '13px' } },
    settings.last_auto_backup_at || settings.last_auto_backup_attempt_at
      ? `${settings.last_auto_backup_at || '尚無成功備份'}（${settings.last_auto_backup_status || ''}`
        + `${settings.last_auto_backup_error ? '：' + settings.last_auto_backup_error : ''}）`
        + (settings.last_auto_backup_attempt_at
          && settings.last_auto_backup_attempt_at !== settings.last_auto_backup_at
          ? `；最近嘗試 ${settings.last_auto_backup_attempt_at}，失敗約 1 小時後自動重試`
          : '')
      : '尚未自動備份');
  const saveMsg = el('span', { style: { fontSize: '13px', color: 'var(--primary)', display: 'none' } }, '已儲存');

  const auditWrap = el('div', { id: 'audit-wrap' },
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')),
  );
  const auditAction = el('select', { 'aria-label': '稽核動作篩選' }, el('option', { value: '' }, '所有動作'), ...['create', 'update', 'delete', 'reset', 'restore'].map((value) => el('option', { value }, value)));
  const auditSearch = el('input', { type: 'search', class: 'search-input', placeholder: '搜尋資料表、備註或記錄 ID', 'aria-label': '搜尋稽核紀錄' });
  const auditControls = el('div', { class: 'toolbar' }, auditAction, auditSearch, el('button', { class: 'btn btn-ghost', onclick: () => loadAudit() }, '套用篩選'));
  let pendingCsv = null;
  const csvPreviewWrap = el('div', { class: 'table-wrap', style: { marginTop: '12px' } });
  const csvImportNoteInput = el('input', {
    type: 'text', maxlength: '2000', style: { minWidth: '320px' },
    placeholder: '匯入備註（有異常列時必填，將寫入稽核）', 'aria-label': 'CSV 匯入備註',
  });
  const restoreFile = el('input', { type: 'file', accept: '.zip,.db,.sqlite,application/zip,application/octet-stream', 'aria-label': '選擇備份檔（zip 備份包或舊版 .db）' });
  const csvConfirmBtn = el('button', { id: 'csv-confirm-import', class: 'btn btn-primary', hidden: true, onclick: async () => {
    if (!pendingCsv || csvConfirmBtn.disabled) return;
    if (pendingCsv.anomalyRows > 0 && !csvImportNoteInput.value.trim()) {
      await alertDialog({ title: '請填寫匯入備註', message: `匯入內容含 ${pendingCsv.anomalyRows} 列需確認異常（補登舊單／未來日期／0 元／低於成本等），請填寫匯入備註說明後再確認匯入。`, tone: 'error' });
      csvImportNoteInput.focus();
      return;
    }
    csvConfirmBtn.disabled = true;
    try {
      const noteParam = csvImportNoteInput.value.trim()
        ? `&note=${encodeURIComponent(csvImportNoteInput.value.trim())}` : '';
      const response = await fetch(`/api/settings/csv/import?type=${encodeURIComponent(pendingCsv.type)}&confirm=1${noteParam}`, { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: pendingCsv.text });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || '匯入失敗');
      await alertDialog({ title: '匯入完成', message: `匯入完成：新增 ${body.data.imported} 筆，略過 ${body.data.skipped} 筆，錯誤 ${body.data.errors.length} 筆。` });
      pendingCsv = null;
      csvConfirmBtn.hidden = true;
      csvImportNoteInput.value = '';
      csvPreviewWrap.replaceChildren();
      document.getElementById('csv-file').value = '';
      document.getElementById('csv-file-name').textContent = '';
    } catch (err) { await alertDialog({ title: '匯入失敗', message: err.message || '匯入失敗', tone: 'error' }); }
    finally { csvConfirmBtn.disabled = false; }
  } }, '確認匯入');

  element.replaceChildren(
    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '公司資料'),
      el('div', { class: 'form-grid', style: { padding: '0', border: 'none', boxShadow: 'none', background: 'transparent' } },
        field('公司名稱', companyNameInput),
        field('統一編號', companyTaxIdInput),
        field('電話', companyPhoneInput),
        field('地址', companyAddressInput),
        field('預設稅率', defaultTaxRateInput),
      ),
      el('div', { style: { marginTop: '20px', display: 'flex', gap: '10px', alignItems: 'center' } },
        ...(me?.role === 'admin' ? [el('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            saveMsg.style.display = 'none';
            try {
              await api.put('/api/settings', {
                company_name: companyNameInput.value,
                company_tax_id: companyTaxIdInput.value,
                company_phone: companyPhoneInput.value,
                company_address: companyAddressInput.value,
                default_tax_rate: defaultTaxRateInput.value,
                auto_backup_enabled: autoBackupCheckbox.checked ? '1' : '0',
                backup_dir: backupDirInput.value.trim() || 'backups',
                backup_secondary_dir: backupSecondaryInput.value.trim(),
                backup_keep: backupKeepInput.value,
              });
              const refreshed = await api.get('/api/settings');
              backupDirDisplay.textContent = refreshed.backup_dir_resolved || backupDirInput.value.trim() || 'backups';
              backupSecondaryDisplay.textContent = refreshed.backup_secondary_dir_resolved || '（未設定）';
              secondaryWarn.style.display = refreshed.backup_secondary_dir ? 'none' : 'block';
              saveMsg.textContent = '設定已儲存';
              saveMsg.style.display = 'inline';
              setTimeout(() => { saveMsg.style.display = 'none'; }, 2500);
            } catch (err) {
              await alertDialog({ title: '儲存失敗', message: err.message || '儲存失敗', tone: 'error' });
            }
          },
        }, '儲存設定')] : []),
        saveMsg,
      ),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '期間關帳'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0', lineHeight: '1.6' } },
        '關帳後，關帳日（含）以前的進貨、銷貨、退貨、庫存調整與收付款不可建立、編輯或刪除；與對帳單鎖定並存，取較嚴者。解鎖限管理者且必填原因，關帳/解鎖皆寫入稽核。'),
      el('div', { style: { marginBottom: '16px' } }, closeStatusText),
      ...(me?.role === 'admin' ? [el('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' } },
        field('關帳至', closeThroughInput),
        el('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            const through = closeThroughInput.value;
            const today = new Intl.DateTimeFormat('en-CA', {
              timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
            }).format(new Date());
            const isFuture = through > today;
            const ok = await confirmDialog({
              title: '確認關帳',
              message: isFuture
                ? `警告：關帳日 ${through} 晚於今天 ${today}（未來日期）。`
                  + '關帳後該日（含）以前單據不可建/改/刪，未來單據亦會被擋。確定要關帳至未來日？'
                : `確定關帳至 ${through}？該日（含）以前單據將不可建/改/刪。`,
              confirmText: isFuture ? '確認關帳至未來日' : '確認關帳',
              danger: isFuture,
            });
            if (!ok) return;
            try {
              const result = await api.post('/api/settings/period-close', {
                through, confirm_future: isFuture,
              });
              closeStatusText.textContent = `已關帳至 ${result.closed_through}（含當日以前單據不可建/改/刪）`;
              await alertDialog({ title: '關帳完成', message: `已關帳至 ${result.closed_through}。` });
            } catch (err) {
              await alertDialog({ title: '關帳失敗', message: err.message || '關帳失敗', tone: 'error' });
            }
          },
        }, '關帳'),
        reopenReasonInput,
        el('button', {
          class: 'btn btn-ghost',
          onclick: async () => {
            if (!reopenReasonInput.value.trim()) {
              await alertDialog({ title: '解鎖失敗', message: '解鎖必須填寫原因。', tone: 'error' });
              return;
            }
            try {
              await api.post('/api/settings/period-close/reopen', { reason: reopenReasonInput.value.trim() });
              closeStatusText.textContent = '尚未關帳';
              reopenReasonInput.value = '';
              await alertDialog({ title: '解鎖完成', message: '期間已解鎖，原因已寫入稽核。' });
            } catch (err) {
              await alertDialog({ title: '解鎖失敗', message: err.message || '解鎖失敗', tone: 'error' });
            }
          },
        }, '解鎖'),
      )] : []),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '變更密碼'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0', lineHeight: '1.6' } },
        '變更密碼後，其他裝置上的工作階段會全部失效，只保留這次登入。',
      ),
      el('div', { class: 'form-grid', style: { padding: '0', border: 'none', boxShadow: 'none', background: 'transparent' } },
        field('目前密碼', currentPwInput),
        field('新密碼', newPwInput),
        field('確認新密碼', confirmPwInput),
      ),
      el('div', { style: { marginTop: '20px', display: 'flex', gap: '10px', alignItems: 'center' } },
        el('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            pwMsg.style.display = 'none';
            if (newPwInput.value !== confirmPwInput.value) {
              await alertDialog({ title: '變更失敗', message: '兩次輸入的新密碼不一致。', tone: 'error' });
              return;
            }
            try {
              await api.post('/api/auth/change-password', {
                current_password: currentPwInput.value,
                new_password: newPwInput.value,
              });
              currentPwInput.value = '';
              newPwInput.value = '';
              confirmPwInput.value = '';
              pwMsg.textContent = '密碼已變更。';
              pwMsg.style.display = 'inline';
              setTimeout(() => { pwMsg.style.display = 'none'; }, 2500);
            } catch (err) {
              await alertDialog({ title: '變更失敗', message: err.message || '變更密碼失敗', tone: 'error' });
            }
          },
        }, '變更密碼'),
        pwMsg,
      ),
    ),

    ...(me?.role === 'admin' ? [el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '使用者管理'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0', lineHeight: '1.6' } },
        '只有管理者可以建立使用者、重設密碼、解鎖、停用或刪除帳號。重設密碼會產生一次性臨時密碼，對方下次登入時須立即變更。',
      ),
      el('div', { class: 'form-grid', style: { padding: '0', border: 'none', boxShadow: 'none', background: 'transparent' } },
        field('使用者名稱', newUsernameInput),
        field('密碼', newUserPwInput),
        field('角色', newUserRoleSelect),
      ),
      el('div', { style: { margin: '16px 0', display: 'flex', gap: '10px', alignItems: 'center' } },
        el('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            try {
              await api.post('/api/users', {
                username: newUsernameInput.value,
                password: newUserPwInput.value,
                role: newUserRoleSelect.value,
              });
              newUsernameInput.value = '';
              newUserPwInput.value = '';
              await loadUsers();
            } catch (err) {
              await alertDialog({ title: '建立失敗', message: err.message || '建立使用者失敗', tone: 'error' });
            }
          },
        }, '建立使用者'),
      ),
      usersWrap,
    )] : []),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '工作階段'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0', lineHeight: '1.6' } },
        me?.role === 'admin' ? '全部使用者的登入工作階段；撤銷後該工作階段立即失效。' : '我目前登入的工作階段；撤銷後該工作階段立即失效。',
      ),
      sessionsWrap,
    ),

    ...(me?.role === 'admin' ? [el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '資料庫備份'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0', lineHeight: '1.6' } },
        '每日自動備份（伺服器啟動與運行中檢查），保留份數與目錄可於下方設定（自動/手動/下載備份共用保留份數，遷移前/還原前/重設前回復點另有獨立保留池，不會被一般備份清理刪掉）；建議次要目錄指向外接硬碟或雲端同步資料夾達成異地保存，且不可與主目錄相同。備份為 zip 包，包含資料庫與全部單據附件（附 SHA256 清單，還原時逐檔驗證）；還原亦接受舊版純 .db 備份，但舊備份不含附件，還原後目前附件將被清除。注意：備份檔未加密，內含帳號密碼雜湊與工作階段雜湊，請比照機密檔案保管；SHA256 僅防意外損壞、不防竄改，只可還原可信來源的備份檔。'
      ),
      secondaryWarn,
      el('div', { class: 'form-grid', style: { padding: '0', border: 'none', boxShadow: 'none', background: 'transparent', marginBottom: '16px' } },
        field('自動備份', el('label', {}, autoBackupCheckbox, ' 啟用每日自動備份')),
        field('備份目錄', backupDirInput),
        field('次要（異地）目錄', backupSecondaryInput),
        field('備份保留份數（自動/手動/下載）', backupKeepInput),
      ),
      el('p', { style: { fontSize: '12px', color: 'var(--muted)', margin: '0 0 16px 0' } },
        '修改備份設定後請按上方「儲存設定」。伺服器未啟動時不會備份。'),
      el('div', { class: 'info-bar', style: { marginBottom: '16px' } },
        el('div', { class: 'info-bar-item' },
          el('span', { class: 'info-bar-label' }, '備份目錄（實際路徑）'),
          backupDirDisplay,
        ),
        el('div', { class: 'info-bar-item' },
          el('span', { class: 'info-bar-label' }, '次要目錄（實際路徑）'),
          backupSecondaryDisplay,
        ),
        el('div', { class: 'info-bar-item' },
          el('span', { class: 'info-bar-label' }, '最後備份'),
          lastBackupDisplay,
        ),
      ),
      el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        el('button', {
          class: 'btn btn-primary',
          disabled: me?.role !== 'admin',
          onclick: async () => {
            try {
              const data = await api.post('/api/settings/backup', {});
              lastBackupDisplay.textContent = new Date().toLocaleString('zh-TW');
              lastBackupDisplay.style.color = 'var(--ink-soft)';
              backupDirDisplay.textContent = data?.path || 'backups/';
              await alertDialog({
                title: data?.degraded ? '備份完成（降級）' : '備份完成',
                message: `已備份至：${data?.path || 'backups/'}`
                  + (data?.warning ? `\n警示：${data.warning}` : ''),
              });
            } catch (err) {
              await alertDialog({ title: '備份失敗', message: err.message || '備份失敗', tone: 'error' });
            }
          },
        }, '立即備份'),
        el('button', {
          class: 'btn btn-ghost',
          disabled: me?.role !== 'admin',
          onclick: async () => {
            try {
              const res = await fetch('/api/settings/backup/download');
              if (!res.ok) throw new Error('下載失敗');
              const blob = await res.blob();
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              // E3：伺服器即時產生備份，檔名含時間；以 Content-Disposition 為準。
              const disposition = res.headers.get('content-disposition') || '';
              const starMatch = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
              const match = /filename="([^"]+)"/.exec(disposition);
              a.download = starMatch ? decodeURIComponent(starMatch[1])
                : (match ? decodeURIComponent(match[1]) : '進銷存備份.zip');
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              URL.revokeObjectURL(url);
              const backupWarning = res.headers.get('x-backup-warning');
              if (backupWarning) {
                await alertDialog({
                  title: '下載完成（降級備份）',
                  message: `警示：${decodeURIComponent(backupWarning)}`,
                });
              }
            } catch (err) {
              await alertDialog({ title: '下載失敗', message: err.message || '備份下載失敗', tone: 'error' });
            }
          },
        }, '下載備份'),
        el('button', {
          class: 'btn btn-danger',
          disabled: me?.role !== 'admin',
          onclick: async () => {
            const rebuildConfirm = el('input', { type: 'text', placeholder: '輸入「重建空白資料庫」以確認', style: { width: '100%', marginTop: '8px' } });
            const dlg = el('div', { class: 'modal-overlay', onclick: (ev) => { if (ev.target === dlg) dlg.remove(); } },
              el('div', { class: 'modal' },
                el('div', { class: 'modal-header' }, el('h3', { class: 'modal-title' }, '確認重建空白資料庫')),
                el('div', { class: 'modal-body' },
                  el('div', { style: { marginBottom: '12px' } },
                    el('span', { style: { color: 'var(--danger)', fontWeight: '700' } }, '⚠ 此操作會清空所有資料，且無法復原。')),
                  el('div', {}, el('label', {}, '請輸入「重建空白資料庫」：'), rebuildConfirm),
                ),
                el('div', { class: 'modal-footer' },
                  el('button', { class: 'btn btn-ghost', onclick: () => dlg.remove() }, '取消'),
                  el('button', { class: 'btn btn-danger-solid', onclick: async () => {
                    if (rebuildConfirm.value.trim() !== '重建空白資料庫') {
                      await alertDialog({ title: '驗證未通過', message: '確認文字不符，操作已取消。', tone: 'error' });
                      return;
                    }
                    dlg.remove();
                    try {
                      const result = await api.post('/api/settings/reset', { confirm: rebuildConfirm.value.trim() });
                      await alertDialog({
                        title: '重建完成',
                        message: `已清空營運資料。重設前備份：${result.backupPath}`
                          + (result.backup_warning ? `\n警示：${result.backup_warning}` : ''),
                      });
                      location.hash = '#/dashboard';
                    } catch (err) {
                      await alertDialog({ title: '重建失敗', message: err.message || '重建失敗', tone: 'error' });
                    }
                  } }, '確認重建'),
                ),
              )
            );
            document.body.appendChild(dlg);
            rebuildConfirm.focus();
          },
        }, '重建空白資料庫'),
        restoreFile,
        el('button', { class: 'btn btn-ghost', disabled: me?.role !== 'admin', onclick: async () => {
          const file = restoreFile.files?.[0];
          if (!file) return await alertDialog({ title: '尚未選擇檔案', message: '請先選擇備份檔（zip 備份包或舊版 .db）。', tone: 'error' });
          const ok = await confirmDialog({
            title: '確認還原備份',
            message: `還原 ${file.name} 會以備份內容取代目前資料與附件。系統會先備份目前資料（含附件）；若選擇舊版 .db 備份，目前附件將被清除。還原後全部登入工作階段將被撤銷（須重新登入），備份目錄等備份設定保留現行值。只可還原可信來源的備份檔。確定要繼續嗎？`,
            confirmText: '確認還原',
            danger: true,
          });
          if (!ok) return;
          try {
            const response = await fetch('/api/settings/restore', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || '還原失敗');
            await alertDialog({ title: '還原完成', message: (result.data.legacy
              ? `已還原舊版 .db 備份，原有 ${result.data.attachments_cleared ?? 0} 份附件已清除。原資料備份：${result.data.backupPath}`
              : `還原完成，含 ${result.data.attachments_restored ?? 0} 份附件（SHA256 已驗證）。原資料備份：${result.data.backupPath}`)
                + (result.data.restore_warning ? `\n警示：${result.data.restore_warning}` : '')
                + (result.data.pre_restore_backup_warning ? `\n警示：${result.data.pre_restore_backup_warning}` : '')
                + (result.data.security_warning ? `\n${result.data.security_warning}` : '') });
            location.hash = '#/dashboard';
            location.reload();
          } catch (err) { await alertDialog({ title: '還原失敗', message: err.message || '還原失敗', tone: 'error' }); }
        } }, '驗證並還原備份'),
      ),
    ),

    ] : []),

    ...(me?.role === 'admin' ? [el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '稽核紀錄'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0' } }, '最近 50 筆操作紀錄（時間為 Asia/Taipei），可展開查看修改前後值。'),
      auditControls,
      auditWrap,
    ),

    ] : []),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '資料匯入 / 匯出（CSV）'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0', lineHeight: '1.6' } },
      '匯入限管理者操作。匯入前先預覽每列新增、略過或錯誤，異常列（補登舊單／未來日期／0 元／低於成本）會標示並要求填寫匯入備註寫入稽核。主檔重複依自然鍵略過；交易單按來源單號分組並防止重複匯入。金額欄位使用整數「分」。',
      ),
      el('div', { class: 'form-row', style: { marginBottom: '12px', flexWrap: 'wrap' } },
        formGroup('資料類型', el('select', { id: 'csv-type', style: { width: '180px' } },
          el('option', { value: 'products' }, '商品（庫存）'),
          el('option', { value: 'suppliers' }, '供應商'),
          el('option', { value: 'customers' }, '客戶'),
          el('option', { value: 'purchases' }, '進貨單'),
          el('option', { value: 'sales' }, '銷貨單'),
        )),
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          el('input', { type: 'file', id: 'csv-file', accept: '.csv', style: { display: 'none' } }),
          ...(isAdmin() ? [el('button', {
            type: 'button',
            class: 'btn btn-primary',
            onclick: async () => {
              document.getElementById('csv-file').click();
            },
          }, '選擇 CSV 檔案')] : []),
          el('span', { id: 'csv-file-name', style: { fontSize: '13px', color: 'var(--muted)' } }, ''),
        ),
      ),
      el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        // 全量匯出（含個資）限 admin/operator，reader 不顯示（後端亦 403）。
        ...(canWrite() ? [el('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            const type = document.getElementById('csv-type').value;
            try {
              const res = await fetch(`/api/settings/csv/export?type=${encodeURIComponent(type)}`);
              if (!res.ok) throw new Error('匯出失敗');
              const blob = await res.blob();
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = `進銷存-${type}-${new Date().toISOString().slice(0, 10)}.csv`;
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              URL.revokeObjectURL(url);
            } catch (err) {
              await alertDialog({ title: '匯出失敗', message: err.message || '匯出失敗', tone: 'error' });
            }
          },
        }, '匯出 CSV')] : []),
        ...(isAdmin() ? [el('button', {
          class: 'btn btn-ghost',
          onclick: async () => {
            const fileInput = document.getElementById('csv-file');
            const file = fileInput.files?.[0];
            if (!file) return await alertDialog({ title: '尚未選擇檔案', message: '請先選擇 CSV 檔案。', tone: 'error' });
            const type = document.getElementById('csv-type').value;
            const text = await file.text();
            try {
              const res = await fetch(`/api/settings/csv/preview?type=${encodeURIComponent(type)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain; charset=utf-8' },
                body: text,
              });
              if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.error || '匯入失敗');
              }
              const result = (await res.json()).data;
              pendingCsv = { type, text, anomalyRows: result.anomaly_rows ?? 0 };
              csvPreviewWrap.replaceChildren(
                el('p', { role: 'status' }, `可匯入 ${result.ready} 列、將略過 ${result.skipped} 列、錯誤 ${result.errors} 列`
                  + `${result.anomaly_rows ? `，其中 ${result.anomaly_rows} 列含需確認異常（見原因欄），確認匯入前請填寫匯入備註` : ''}。請檢查明細後再確認。`),
                el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'CSV 列'), el('th', {}, '結果'), el('th', {}, '原因'))),
                  el('tbody', {}, ...result.rows.map((row) => el('tr', {}, el('td', {}, row.row), el('td', {}, row.status === 'ready' ? '新增' : row.status === 'skip' ? '略過' : '錯誤'), el('td', {}, [row.reason || row.source_doc_no, ...(row.anomalies ?? []).map((a) => `⚠ ${a.label}：${a.message}`)].filter(Boolean).join('；') || '—'))))),
              );
              csvConfirmBtn.hidden = result.ready === 0;
            } catch (err) {
              await alertDialog({ title: '預覽失敗', message: err.message || '匯入失敗', tone: 'error' });
            }
          },
        }, '預覽匯入')] : []),
        ...(isAdmin() ? [csvImportNoteInput, csvConfirmBtn] : []),
      ),
      csvPreviewWrap,
      el('div', { style: { marginTop: '20px', borderTop: '1px solid var(--border)', paddingTop: '16px' } },
        el('h4', { style: { margin: '0 0 8px', fontSize: '14px' } }, '發票彙總匯出（供會計申報勾稽）'),
        el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 12px 0' } },
          '銷貨、進貨、退貨折讓三段，金額單位新台幣元。唯讀角色不含進貨段。'),
        el('div', { class: 'form-row', style: { flexWrap: 'wrap', alignItems: 'flex-end' } },
          formGroup('起日', el('input', { id: 'invoice-summary-from', type: 'date', style: { width: '160px' } })),
          formGroup('迄日', el('input', { id: 'invoice-summary-to', type: 'date', style: { width: '160px' } })),
          el('button', {
            class: 'btn btn-primary',
            onclick: async () => {
              const from = document.getElementById('invoice-summary-from').value;
              const to = document.getElementById('invoice-summary-to').value;
              const qs = new URLSearchParams();
              if (from) qs.set('from', from);
              if (to) qs.set('to', to);
              try {
                const res = await fetch(`/api/reports/invoice-summary?${qs.toString()}`);
                if (!res.ok) {
                  const err = await res.json().catch(() => ({}));
                  throw new Error(err.error || '匯出失敗');
                }
                const blob = await res.blob();
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `進銷存-發票彙總-${new Date().toISOString().slice(0, 10)}.csv`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
              } catch (err) {
                await alertDialog({ title: '匯出失敗', message: err.message || '匯出失敗', tone: 'error' });
              }
            },
          }, '匯出發票彙總 CSV'),
        ),
      ),
      el('div', { id: 'csv-hint', style: { marginTop: '12px', fontSize: '12px', color: 'var(--muted)' } },
        el('details', {},
          el('summary', {}, '匯入格式說明'),
          el('pre', { style: { marginTop: '8px', fontSize: '12px', background: 'var(--surface-alt)', padding: '8px', borderRadius: 'var(--radius)', overflowX: 'auto' } },
            'products: name, sku, barcode, spec, material, product_type, price_unit, default_sale_price_twd, components, safety_stock, note, is_active\n' +
            'suppliers: name, contact, phone, mobile, fax, address, tax_id, payment_type, note, is_active\n' +
            'customers: name, contact, phone, mobile, fax, address, tax_id, note, is_active\n' +
            'purchases: doc_no, date, supplier_name, import_mode, tax_rate, tax_in_cost, customs_duty_twd, freight_twd, paid, paid_amount_twd, supplier_invoice_no, supplier_invoice_date, note, source_currency, source_amount, source_exchange_rate, product_name, product_spec, product_material, product_sku, qty, price_unit, unit_price_twd, item_note\n' +
            'sales: doc_no, date, customer_name, tax_rate, paid, paid_amount_twd, invoice_no, invoice_date, invoice_status, note, product_name, product_spec, product_material, product_sku, qty, price_unit, unit_price_twd, item_note\n' +
            '第一列為標題；交易單每列一品項、同一 doc_no 多列合併；金額為整數「分」（台幣），商品/往來對象名稱需完全相符；重複來源單號會略過。UTF-8 編碼。\n' +
            '進貨 import_mode 為 overseas（海外，稅率強制 0）或 local（本土）；source_currency/source_amount/source_exchange_rate 為原幣別備註（選填，三欄全填或全空，不影響金額計算）。\n' +
            'product_type 為 part（零件，pcs）或 set（套件）；set 必須以 components 欄填組成「SKU:每組用量;SKU:每組用量」（至少一個零件，分號分隔，零件列可排在 set 之後，每組用量最多 3 位小數），空組成 set 將列入錯誤報告；零件不可填 components。銷貨數量填「組」、單價為每組台幣價；進貨只能進零件（pcs）。100pcs 已移除，出現將列入錯誤報告。'
          ),
        ),
      ),
    ),
  );

  // 載入稽核紀錄
  async function loadAudit() {
  try {
    const params = new URLSearchParams({ limit: '50' });
    if (auditAction.value) params.set('action', auditAction.value);
    if (auditSearch.value.trim()) params.set('q', auditSearch.value.trim());
    const rows = (await api.get(`/api/settings/audit?${params}`)) || [];
    if (rows.length === 0) {
      auditWrap.replaceChildren(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '尚無稽核紀錄'),
          el('div', { class: 'empty-state-desc' }, '進行操作後，紀錄會顯示在這裡。'),
        )
      );
    } else {
      auditWrap.replaceChildren(
        el('div', { class: 'table-wrap' },
          el('table', {},
            el('thead', {},
              el('tr', {},
                el('th', {}, '時間'),
                el('th', {}, '動作'),
                el('th', {}, '資料表'),
                el('th', { class: 'numeric' }, '記錄 ID'),
                el('th', {}, '使用者'),
                el('th', {}, '備註'),
                el('th', {}, '變更內容'),
              )
            ),
            el('tbody', {},
              ...rows.map((row) => el('tr', {},
                el('td', { style: { fontSize: '13px', whiteSpace: 'nowrap' } }, fmtTaipeiTime(row.at)),
                el('td', {}, el('span', { class: 'badge badge-muted' }, row.action)),
                el('td', { class: 'mono', style: { fontSize: '13px' } }, row.table_name),
                el('td', { class: 'numeric' }, row.record_id ?? '—'),
                el('td', {}, row.username ?? '—'),
                el('td', { style: { color: 'var(--muted)', fontSize: '13px' } }, row.note ?? '—'),
                el('td', {}, el('details', {}, el('summary', {}, '查看前後值'), el('pre', { class: 'audit-json' },
                  `修改前：\n${prettyJson(row.before_json)}\n\n修改後：\n${prettyJson(row.after_json)}`))),
              ))
            )
          )
        )
      );
    }
  } catch (err) {
    auditWrap.replaceChildren(
      el('div', { class: 'field-error' }, `載入稽核失敗：${err.message}`)
    );
  }
  }
  // D1：載入使用者列表（限管理者）
  async function loadUsers() {
    if (me?.role !== 'admin') return;
    try {
      const users = (await api.get('/api/users')) || [];
      usersWrap.replaceChildren(
        el('div', { class: 'table-wrap' },
          el('table', {},
            el('thead', {}, el('tr', {}, el('th', {}, '使用者'), el('th', {}, '角色'), el('th', {}, '狀態'), el('th', {}, '失敗次數'), el('th', {}, '鎖定'), el('th', {}, '操作'))),
            el('tbody', {}, ...users.map((u) => el('tr', {},
              el('td', { style: { fontWeight: '600' } }, u.username),
              el('td', {}, { admin: '管理者', operator: '操作者', reader: '唯讀' }[u.role] || u.role),
              el('td', {}, u.is_active ? '啟用' : '停用'),
              el('td', { class: 'numeric' }, String(u.failed_attempts)),
              el('td', {}, u.locked_until && Date.parse(u.locked_until) > Date.now() ? `鎖定至 ${u.locked_until}` : '—'),
              el('td', {}, el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                el('button', { class: 'btn btn-ghost btn-sm', onclick: async () => {
                  try {
                    const r = await api.post(`/api/users/${u.id}/reset-password`, {});
                    await alertDialog({ title: '臨時密碼', message: `使用者「${u.username}」的臨時密碼（只顯示一次）：${r.temp_password}\n請轉告對方以此登入，登入後須立即變更密碼。` });
                    await loadUsers();
                  } catch (err) { await alertDialog({ title: '重設失敗', message: err.message, tone: 'error' }); }
                } }, '重設密碼'),
                el('button', { class: 'btn btn-ghost btn-sm', disabled: !(u.locked_until && Date.parse(u.locked_until) > Date.now()) && u.failed_attempts === 0, onclick: async () => {
                  try { await api.post(`/api/users/${u.id}/unlock`, {}); await loadUsers(); } catch (err) { await alertDialog({ title: '解鎖失敗', message: err.message, tone: 'error' }); }
                } }, '解鎖'),
                el('button', { class: 'btn btn-ghost btn-sm', disabled: u.id === me.id, onclick: async () => {
                  try { await api.put(`/api/users/${u.id}`, { is_active: u.is_active ? 0 : 1 }); await loadUsers(); } catch (err) { await alertDialog({ title: '操作失敗', message: err.message, tone: 'error' }); }
                } }, u.is_active ? '停用' : '啟用'),
                el('button', { class: 'btn btn-danger btn-sm', disabled: u.id === me.id, onclick: async () => {
                  const ok = await confirmDialog({ title: '確認刪除使用者', message: `確定要刪除使用者「${u.username}」嗎？此操作無法復原。`, confirmText: '確認刪除', danger: true });
                  if (!ok) return;
                  try { await api.del(`/api/users/${u.id}`); await loadUsers(); } catch (err) { await alertDialog({ title: '刪除失敗', message: err.message, tone: 'error' }); }
                } }, '刪除'),
              )),
            ))),
          ),
        ),
      );
    } catch (err) {
      usersWrap.replaceChildren(el('div', { class: 'field-error' }, `載入使用者失敗：${err.message}`));
    }
  }

  // D1：載入工作階段列表（管理者看全部，一般使用者只看自己的）
  async function loadSessions() {
    try {
      const sessions = (await api.get('/api/auth/sessions')) || [];
      if (sessions.length === 0) {
        sessionsWrap.replaceChildren(el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '目前沒有有效的工作階段。')));
        return;
      }
      sessionsWrap.replaceChildren(
        el('div', { class: 'table-wrap' },
          el('table', {},
            el('thead', {}, el('tr', {}, el('th', {}, '使用者'), el('th', {}, '建立時間'), el('th', {}, '最後活動'), el('th', {}, '到期時間'), el('th', {}, '操作'))),
            el('tbody', {}, ...sessions.map((s) => el('tr', {},
              el('td', { style: { fontWeight: '600' } }, s.username),
              el('td', { style: { fontSize: '13px' } }, s.created_at),
              el('td', { style: { fontSize: '13px' } }, s.last_seen_at),
              el('td', { style: { fontSize: '13px' } }, s.expires_at),
              el('td', {}, el('button', { class: 'btn btn-ghost btn-sm', onclick: async () => {
                try { await api.del(`/api/auth/sessions/${s.id}`); await loadSessions(); } catch (err) { await alertDialog({ title: '撤銷失敗', message: err.message, tone: 'error' }); }
              } }, '撤銷')),
            ))),
          ),
        ),
      );
    } catch (err) {
      sessionsWrap.replaceChildren(el('div', { class: 'field-error' }, `載入工作階段失敗：${err.message}`));
    }
  }
  loadUsers();
  loadSessions();
  if (me?.role === 'admin') loadAudit();
  auditSearch.addEventListener('keydown', (event) => { if (event.key === 'Enter') loadAudit(); });

  // CSV 檔案名稱顯示
  const csvFileInput = document.getElementById('csv-file');
  const csvFileNameDisplay = document.getElementById('csv-file-name');
  if (csvFileInput && csvFileNameDisplay) {
    csvFileInput.addEventListener('change', () => {
      const file = csvFileInput.files?.[0];
      csvFileNameDisplay.textContent = file ? file.name : '';
    });
  }
}

function field(label, input) {
  const id = `settings-${Math.random().toString(36).slice(2)}`;
  input.id = id;
  return el('div', { class: 'form-field' },
    el('label', { for: id }, label),
    input,
  );
}

function prettyJson(value) {
  if (!value) return '—';
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return String(value); }
}

function formGroup(label, control, style = {}) {
  const id = control.id || `settings-${Math.random().toString(36).slice(2)}`;
  control.id = id;
  return el('div', { class: 'form-group', style }, el('label', { for: id }, label), control);
}

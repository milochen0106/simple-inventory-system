// 設定頁（spec §8：公司資料、備份、重建）。
import { api } from '../lib/api.mjs';
import { el, money, mount, confirmDialog, alertDialog } from '../lib/dom.mjs';

export async function render(element, params) {
  element.replaceChildren(
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')),
  );

  // 載入設定
  let settings = {};
  try {
    settings = (await api.get('/api/settings')) || {};
  } catch (err) {
    element.replaceChildren(
      el('div', { class: 'empty-state' },
        el('div', { class: 'empty-state-title' }, '載入設定失敗'),
        el('div', { class: 'empty-state-desc' }, err.message),
      )
    );
    return;
  }

  const companyNameInput = el('input', { type: 'text', value: settings.company_name || '', placeholder: '例如：〇〇企業行' });
  const companyTaxIdInput = el('input', { type: 'text', value: settings.company_tax_id || '', placeholder: '8 碼統編' });
  const companyPhoneInput = el('input', { type: 'text', value: settings.company_phone || '', placeholder: '聯絡電話' });
  const companyAddressInput = el('input', { type: 'text', value: settings.company_address || '', placeholder: '公司地址' });
  const defaultTaxRateInput = el('input', { type: 'text', value: settings.default_tax_rate || '0.05', placeholder: '0.05' });
  const defaultExchangeRateInput = el('input', { type: 'text', value: settings.default_exchange_rate || '', placeholder: '例如 4.35' });

  const backupDirDisplay = el('span', { class: 'mono', style: { fontSize: '13px' } }, 'backups/');
  const lastBackupDisplay = el('span', { class: 'text-muted', style: { fontSize: '13px' } }, '尚未備份');
  const saveMsg = el('span', { style: { fontSize: '13px', color: 'var(--primary)', display: 'none' } }, '已儲存');

  const auditWrap = el('div', { id: 'audit-wrap' },
    el('div', { class: 'empty-state' }, el('div', { class: 'empty-state-desc' }, '載入中…')),
  );
  const auditAction = el('select', { 'aria-label': '稽核動作篩選' }, el('option', { value: '' }, '所有動作'), ...['create', 'update', 'delete', 'reset', 'restore'].map((value) => el('option', { value }, value)));
  const auditSearch = el('input', { type: 'search', class: 'search-input', placeholder: '搜尋資料表、備註或記錄 ID', 'aria-label': '搜尋稽核紀錄' });
  const auditControls = el('div', { class: 'toolbar' }, auditAction, auditSearch, el('button', { class: 'btn btn-ghost', onclick: () => loadAudit() }, '套用篩選'));
  let pendingCsv = null;
  const csvPreviewWrap = el('div', { class: 'table-wrap', style: { marginTop: '12px' } });
  const restoreFile = el('input', { type: 'file', accept: '.db,.sqlite,application/octet-stream', 'aria-label': '選擇 SQLite 備份檔' });
  const csvConfirmBtn = el('button', { id: 'csv-confirm-import', class: 'btn btn-primary', hidden: true, onclick: async () => {
    if (!pendingCsv) return;
    try {
      const response = await fetch(`/api/settings/csv/import?type=${encodeURIComponent(pendingCsv.type)}&confirm=1`, { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: pendingCsv.text });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || '匯入失敗');
      await alertDialog({ title: '匯入完成', message: `匯入完成：新增 ${body.data.imported} 筆，略過 ${body.data.skipped} 筆，錯誤 ${body.data.errors.length} 筆。` });
      pendingCsv = null;
      csvConfirmBtn.hidden = true;
      csvPreviewWrap.replaceChildren();
      document.getElementById('csv-file').value = '';
      document.getElementById('csv-file-name').textContent = '';
    } catch (err) { await alertDialog({ title: '匯入失敗', message: err.message || '匯入失敗', tone: 'error' }); }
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
        field('預設匯率', defaultExchangeRateInput),
      ),
      el('div', { style: { marginTop: '20px', display: 'flex', gap: '10px', alignItems: 'center' } },
        el('button', {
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
                default_exchange_rate: defaultExchangeRateInput.value,
              });
              saveMsg.textContent = '設定已儲存';
              saveMsg.style.display = 'inline';
              setTimeout(() => { saveMsg.style.display = 'none'; }, 2500);
            } catch (err) {
              await alertDialog({ title: '儲存失敗', message: err.message || '儲存失敗', tone: 'error' });
            }
          },
        }, '儲存設定'),
        saveMsg,
      ),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '資料庫備份'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0', lineHeight: '1.6' } },
        '備份至 backups/ 目錄，檔名含時間戳記。系統會自動保留最近 7 份備份。'
      ),
      el('div', { class: 'info-bar', style: { marginBottom: '16px' } },
        el('div', { class: 'info-bar-item' },
          el('span', { class: 'info-bar-label' }, '備份目錄'),
          backupDirDisplay,
        ),
        el('div', { class: 'info-bar-item' },
          el('span', { class: 'info-bar-label' }, '最後備份'),
          lastBackupDisplay,
        ),
      ),
      el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        el('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            try {
              const data = await api.post('/api/settings/backup', {});
              lastBackupDisplay.textContent = new Date().toLocaleString('zh-TW');
              lastBackupDisplay.style.color = 'var(--ink-soft)';
              backupDirDisplay.textContent = data?.path || 'backups/';
              await alertDialog({ title: '備份完成', message: `已備份至：${data?.path || 'backups/'}` });
            } catch (err) {
              await alertDialog({ title: '備份失敗', message: err.message || '備份失敗', tone: 'error' });
            }
          },
        }, '立即備份'),
        el('button', {
          class: 'btn btn-ghost',
          onclick: async () => {
            try {
              const res = await fetch('/api/settings/backup/download');
              if (!res.ok) throw new Error('下載失敗');
              const blob = await res.blob();
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = '進銷存備份.db';
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              URL.revokeObjectURL(url);
            } catch (err) {
              await alertDialog({ title: '下載失敗', message: err.message || '備份下載失敗', tone: 'error' });
            }
          },
        }, '下載備份'),
        el('button', {
          class: 'btn btn-danger',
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
                      await alertDialog({ title: '重建完成', message: `已清空營運資料。重設前備份：${result.backupPath}` });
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
        el('button', { class: 'btn btn-ghost', onclick: async () => {
          const file = restoreFile.files?.[0];
          if (!file) return await alertDialog({ title: '尚未選擇檔案', message: '請先選擇 SQLite 備份檔。', tone: 'error' });
          const ok = await confirmDialog({
            title: '確認還原備份',
            message: `還原 ${file.name} 會以備份內容取代目前資料。系統會先備份目前資料，確定要繼續嗎？`,
            confirmText: '確認還原',
            danger: true,
          });
          if (!ok) return;
          try {
            const response = await fetch('/api/settings/restore', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || '還原失敗');
            await alertDialog({ title: '還原完成', message: `還原完成。原資料備份：${result.data.backupPath}` });
            location.hash = '#/dashboard';
            location.reload();
          } catch (err) { await alertDialog({ title: '還原失敗', message: err.message || '還原失敗', tone: 'error' }); }
        } }, '驗證並還原備份'),
      ),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '稽核紀錄'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0' } }, '最近 50 筆操作紀錄，可展開查看修改前後值。'),
      auditControls,
      auditWrap,
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '資料匯入 / 匯出（CSV）'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0', lineHeight: '1.6' } },
      '匯入前先預覽每列新增、略過或錯誤。主檔重複依自然鍵略過；交易單按來源單號分組並防止重複匯入。金額欄位使用整數「分」。',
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
          el('button', {
            type: 'button',
            class: 'btn btn-primary',
            onclick: async () => {
              document.getElementById('csv-file').click();
            },
          }, '選擇 CSV 檔案'),
          el('span', { id: 'csv-file-name', style: { fontSize: '13px', color: 'var(--muted)' } }, ''),
        ),
      ),
      el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        el('button', {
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
        }, '匯出 CSV'),
        el('button', {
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
              pendingCsv = { type, text };
              csvPreviewWrap.replaceChildren(
                el('p', { role: 'status' }, `可匯入 ${result.ready} 列、將略過 ${result.skipped} 列、錯誤 ${result.errors} 列。請檢查明細後再確認。`),
                el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'CSV 列'), el('th', {}, '結果'), el('th', {}, '原因'))),
                  el('tbody', {}, ...result.rows.map((row) => el('tr', {}, el('td', {}, row.row), el('td', {}, row.status === 'ready' ? '新增' : row.status === 'skip' ? '略過' : '錯誤'), el('td', {}, row.reason || row.source_doc_no || '—'))))),
              );
              csvConfirmBtn.hidden = result.ready === 0;
            } catch (err) {
              await alertDialog({ title: '預覽失敗', message: err.message || '匯入失敗', tone: 'error' });
            }
          },
        }, '預覽匯入'),
        csvConfirmBtn,
      ),
      csvPreviewWrap,
      el('div', { id: 'csv-hint', style: { marginTop: '12px', fontSize: '12px', color: 'var(--muted)' } },
        el('details', {},
          el('summary', {}, '匯入格式說明'),
          el('pre', { style: { marginTop: '8px', fontSize: '12px', background: 'var(--surface-alt)', padding: '8px', borderRadius: 'var(--radius)', overflowX: 'auto' } },
            'products: name, spec, material, price_unit, safety_stock, note, is_active\n' +
            'suppliers: name, contact, phone, mobile, fax, address, tax_id, payment_type, note, is_active\n' +
            'customers: name, contact, phone, mobile, fax, address, tax_id, note, is_active\n' +
            'purchases: doc_no, date, supplier_name, exchange_rate, tax_rate, tax_in_cost, customs_duty_twd, freight_twd, paid, note, product_name, product_spec, product_material, qty, price_unit, unit_price_cny, item_note\n' +
            'sales: doc_no, date, customer_name, tax_rate, paid, note, product_name, product_spec, product_material, qty, price_unit, unit_price_twd, item_note\n' +
            '第一列為標題；交易單每列一品項、同一 doc_no 多列合併；金額為整數「分」，商品/往來對象名稱需完全相符；重複來源單號會略過。UTF-8 編碼。'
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
                el('th', {}, '備註'),
                el('th', {}, '變更內容'),
              )
            ),
            el('tbody', {},
              ...rows.map((row) => el('tr', {},
                el('td', { style: { fontSize: '13px', whiteSpace: 'nowrap' } }, row.at),
                el('td', {}, el('span', { class: 'badge badge-muted' }, row.action)),
                el('td', { class: 'mono', style: { fontSize: '13px' } }, row.table_name),
                el('td', { class: 'numeric' }, row.record_id ?? '—'),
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
  loadAudit();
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

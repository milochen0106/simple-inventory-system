// 設定頁（spec §8：公司資料、備份、重建）。
import { api } from '../lib/api.mjs';
import { el, money, mount } from '../lib/dom.mjs';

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
              alert(err.message || '儲存失敗');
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
              alert(`已備份至：${data?.path || 'backups/'}`);
            } catch (err) {
              alert(err.message || '備份失敗');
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
              alert(err.message || '備份下載失敗');
            }
          },
        }, '下載備份'),
        el('button', {
          class: 'btn btn-danger',
          onclick: async () => {
            const rebuildConfirm = el('input', { type: 'text', placeholder: '輸入「重建空白資料庫」以確認', style: { marginRight: '8px' } });
            const dlg = el('div', { class: 'modal-overlay', onclick: (ev) => { if (ev.target === dlg) dlg.remove(); } },
              el('div', { class: 'modal' },
                el('div', { class: 'modal-header' }, el('h3', { class: 'modal-title' }, '確認重建空白資料庫')),
                el('div', { class: 'modal-body' },
                  el('div', { style: { marginBottom: '12px' } },
                    el('span', { style: { color: 'var(--danger)', fontWeight: '700' } }, '⚠ 此操作會清空所有資料，且無法復原。')),
                  el('div', {}, el('label', {}, '請輸入「重建空白資料庫」：'), el('br'), rebuildConfirm),
                ),
                el('div', { class: 'modal-footer' },
                  el('button', { class: 'btn btn-ghost', onclick: () => dlg.remove() }, '取消'),
                  el('button', { class: 'btn btn-danger', onclick: async () => {
                    if (rebuildConfirm.value.trim() !== '重建空白資料庫') {
                      alert('確認文字不符，操作已取消。');
                      return;
                    }
                    dlg.remove();
                    try {
                      await api.post('/api/settings/backup', {});
                      alert('資料庫已備份。重建功能需關閉伺服器後手動刪除 data/進銷存.db 並重新啟動。');
                    } catch (err) {
                      alert(err.message || '重建失敗');
                    }
                  } }, '確認重建'),
                ),
              )
            );
            document.body.appendChild(dlg);
            rebuildConfirm.focus();
          },
        }, '重建空白資料庫'),
      ),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '稽核紀錄'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0' } }, '最近 50 筆操作紀錄。'),
      auditWrap,
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '資料匯入 / 匯出（CSV）'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0', lineHeight: '1.6' } },
        '支援快速匯入與匯出庫存（商品）、進銷貨單、供應商、客戶清單。匯入時會依欄位比對更新或新增資料；匯出會將目前資料以 CSV 編碼（UTF-8）下載。',
      ),
      el('div', { class: 'form-row', style: { marginBottom: '12px', flexWrap: 'wrap' } },
        formGroup('資料類型', el('select', { id: 'csv-type', style: { width: '180px' } },
          el('option', { value: 'products' }, '商品（庫存）'),
          el('option', { value: 'suppliers' }, '供應商'),
          el('option', { value: 'customers' }, '客戶'),
          el('option', { value: 'purchases' }, '進貨單'),
          el('option', { value: 'sales' }, '銷貨單'),
        )),
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '24px' } },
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
              alert(err.message || '匯出失敗');
            }
          },
        }, '匯出 CSV'),
        el('button', {
          class: 'btn btn-ghost',
          onclick: async () => {
            const fileInput = document.getElementById('csv-file');
            const file = fileInput.files?.[0];
            if (!file) return alert('請先選擇 CSV 檔案');
            const type = document.getElementById('csv-type').value;
            const text = await file.text();
            try {
              const res = await fetch(`/api/settings/csv/import?type=${encodeURIComponent(type)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain; charset=utf-8' },
                body: text,
              });
              if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.error || '匯入失敗');
              }
              const result = await res.json();
              alert(`匯入完成：成功 ${result.imported ?? 0} 筆，失敗 ${result.failed ?? 0} 筆。`);
              fileInput.value = '';
              document.getElementById('csv-file-name').textContent = '';
            } catch (err) {
              alert(err.message || '匯入失敗');
            }
          },
        }, '匯入 CSV'),
      ),
      el('div', { id: 'csv-hint', style: { marginTop: '12px', fontSize: '12px', color: 'var(--muted)' } },
        el('details', {},
          el('summary', {}, '匯入格式說明'),
          el('pre', { style: { marginTop: '8px', fontSize: '12px', background: 'var(--surface-alt)', padding: '8px', borderRadius: 'var(--radius)', overflowX: 'auto' } },
            'products: name, spec, material, price_unit, safety_stock, note\n' +
            'suppliers: name, contact, phone, mobile, fax, address, tax_id, payment_type, note\n' +
            'customers: name, contact, phone, mobile, fax, address, tax_id, note\n' +
            'purchases: date, supplier_name, exchange_rate, tax_rate, customs_duty_twd, freight_twd, note\n' +
            'sales: date, customer_name, tax_rate, note\n' +
            '第一列為標題欄，文字欄位請以 UTF-8 編碼儲存。'
          ),
        ),
      ),
    ),
  );

  // 載入稽核紀錄
  try {
    const rows = (await api.get('/api/settings/audit?limit=50')) || [];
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
              )
            ),
            el('tbody', {},
              ...rows.map((row) => el('tr', {},
                el('td', { style: { fontSize: '13px', whiteSpace: 'nowrap' } }, row.at),
                el('td', {}, el('span', { class: 'badge badge-muted' }, row.action)),
                el('td', { class: 'mono', style: { fontSize: '13px' } }, row.table_name),
                el('td', { class: 'numeric' }, row.record_id ?? '—'),
                el('td', { style: { color: 'var(--muted)', fontSize: '13px' } }, row.note ?? '—'),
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
  return el('div', { class: 'form-field' },
    el('label', {}, label),
    input,
  );
}

function formGroup(label, control, style = {}) {
  return el('div', { class: 'form-group', style }, el('label', {}, label), control);
}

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
          class: 'btn btn-danger',
          onclick: async () => {
            if (!confirm('重建會清空所有資料，且無法復原。確定要重建空白資料庫嗎？')) return;
            try {
              await api.post('/api/settings/backup', {});
              alert('資料庫已備份。重建功能需關閉伺服器後手動刪除 data/進銷存.db 並重新啟動。');
            } catch (err) {
              alert(err.message || '重建失敗');
            }
          },
        }, '重建空白資料庫'),
      ),
    ),

    el('div', { class: 'form-section' },
      el('h3', { class: 'form-section-title' }, '稽核紀錄'),
      el('p', { style: { fontSize: '13px', color: 'var(--muted)', margin: '0 0 16px 0' } }, '最近 50 筆操作紀錄。'),
      auditWrap,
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
}

function field(label, input) {
  return el('div', { class: 'form-field' },
    el('label', {}, label),
    input,
  );
}

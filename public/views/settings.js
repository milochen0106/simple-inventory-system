// 設定頁（spec §8：公司資料、備份、重建）。
import { api } from '../lib/api.mjs';
import { el, money, mount } from '../lib/dom.mjs';

export async function render(element, params) {
  element.replaceChildren(
    el('h2', {}, '設定'),
    el('div', { id: 'settings-wrap' }, '載入中…'),
  );

  const wrap = document.getElementById('settings-wrap');

  // 載入設定
  let settings = {};
  try {
    const data = await api.get('/api/settings');
    settings = data.data || {};
  } catch (err) {
    wrap.replaceChildren(
      el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入設定失敗：${err.message}`)
    );
    return;
  }

  const companyNameInput = el('input', {
    type: 'text', value: settings.company_name || '',
    placeholder: '公司名稱',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '260px' },
  });
  const companyTaxIdInput = el('input', {
    type: 'text', value: settings.company_tax_id || '',
    placeholder: '統編',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '160px' },
  });
  const companyPhoneInput = el('input', {
    type: 'text', value: settings.company_phone || '',
    placeholder: '電話',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '160px' },
  });
  const companyAddressInput = el('input', {
    type: 'text', value: settings.company_address || '',
    placeholder: '地址',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '300px' },
  });
  const defaultTaxRateInput = el('input', {
    type: 'text', value: settings.default_tax_rate || '0.05',
    placeholder: '預設稅率',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '120px' },
  });
  const defaultExchangeRateInput = el('input', {
    type: 'text', value: settings.default_exchange_rate || '',
    placeholder: '預設匯率',
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '120px' },
  });

  const backupDirDisplay = el('span', { style: { fontFamily: 'monospace', fontSize: '12px' } }, 'backups/');
  const lastBackupDisplay = el('span', { style: { fontSize: '13px', color: '#6b6b6b' } }, '尚未備份');

  element.replaceChildren(
    el('h2', {}, '設定'),
    el('div', { style: { background: '#ffffff', padding: '20px', border: '1px solid #d8d4c8', borderRadius: '8px', marginBottom: '24px' } },
      el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px' } },
        el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '公司名稱'),
          companyNameInput,
        ),
        el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '統編'),
          companyTaxIdInput,
        ),
        el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '電話'),
          companyPhoneInput,
        ),
        el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '地址'),
          companyAddressInput,
        ),
        el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '預設稅率'),
          defaultTaxRateInput,
        ),
        el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          el('label', { style: { fontSize: '13px', color: '#6b6b6b' } }, '預設匯率'),
          defaultExchangeRateInput,
        ),
      ),
      el('div', { style: { marginTop: '16px', display: 'flex', gap: '8px', alignItems: 'center' } },
        el('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            try {
              await api.put('/api/settings', {
                company_name: companyNameInput.value,
                company_tax_id: companyTaxIdInput.value,
                company_phone: companyPhoneInput.value,
                company_address: companyAddressInput.value,
                default_tax_rate: defaultTaxRateInput.value,
                default_exchange_rate: defaultExchangeRateInput.value,
              });
              alert('設定已儲存');
            } catch (err) {
              alert(err.message || '儲存失敗');
            }
          },
        }, '儲存設定'),
      ),
    ),
    el('div', { style: { background: '#ffffff', padding: '20px', border: '1px solid #d8d4c8', borderRadius: '8px' } },
      el('h3', { style: { marginTop: '0', fontSize: '16px' } }, '資料庫備份'),
      el('p', { style: { fontSize: '13px', color: '#6b6b6b', marginBottom: '12px' } }, '備份至 backups/ 目錄，檔名含時間戳，可排序。最多保留 7 個備份。'),
      el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '12px' } },
        el('span', { style: { fontSize: '13px', color: '#6b6b6b' } }, '備份目錄：'),
        backupDirDisplay,
        el('span', { style: { fontSize: '13px', color: '#6b6b6b', marginLeft: '8px' } }, '最後備份：'),
        lastBackupDisplay,
      ),
      el('div', { style: { display: 'flex', gap: '8px' } },
        el('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            try {
              const data = await api.post('/api/settings/backup', {});
              lastBackupDisplay.textContent = new Date().toLocaleString();
              backupDirDisplay.textContent = data.data?.path || 'backups/';
              alert(`已備份至：${data.data?.path}`);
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
              // 重建：備份現有資料庫，刪除，重新初始化
              await api.post('/api/settings/backup', {});
              alert('資料庫已備份。重建功能需關閉伺服器後手動刪除 data/進銷存.db 並重新啟動。');
            } catch (err) {
              alert(err.message || '重建失敗');
            }
          },
        }, '重建空白資料庫'),
      ),
      el('h3', { style: { marginTop: '24px', fontSize: '16px' } }, '稽核紀錄（最近 50 筆）'),
      el('div', { id: 'audit-wrap' }, '載入中…'),
    ),
  );

  // 載入稽核紀錄
  try {
    const data = await api.get('/api/settings/audit?limit=50');
    const rows = data.data || [];
    const auditWrap = document.getElementById('audit-wrap');
    if (rows.length === 0) {
      auditWrap.replaceChildren(el('div', { class: 'empty-state' }, '尚無稽核紀錄。'));
    } else {
      auditWrap.replaceChildren(
        el('table', {},
          el('thead', {},
            el('tr', {},
              el('th', {}, '時間'),
              el('th', {}, '動作'),
              el('th', {}, '表名'),
              el('th', { class: 'numeric' }, '記錄 ID'),
              el('th', {}, '備註'),
            )
          ),
          el('tbody', {},
            ...rows.map((row) => el('tr', {},
              el('td', {}, row.at),
              el('td', {}, row.action),
              el('td', {}, row.table_name),
              el('td', { class: 'numeric' }, row.record_id ?? '—'),
              el('td', {}, row.note ?? '—'),
            ))
          )
        )
      )
    );
  } catch (err) {
    document.getElementById('audit-wrap').replaceChildren(
      el('div', { class: 'field-error', style: { color: '#b3261e' } }, `載入稽核失敗：${err.message}`)
    );
  }
}

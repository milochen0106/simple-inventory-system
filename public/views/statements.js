// 月結帳單頁與列印樣式（spec §8.7）。
import { api } from '../lib/api.mjs';
import { el, money, mount } from '../lib/dom.mjs';
import { periodFor } from '../../shared/domain.mjs';

/** 建立預覽查詢字串。 */
export function statementUrl(params) {
  const qs = new URLSearchParams();
  if (params.type) qs.set('type', params.type);
  if (params.party_id != null) qs.set('party_id', params.party_id);
  if (params.start) qs.set('start', params.start);
  if (params.end) qs.set('end', params.end);
  return qs.toString();
}

/** 將明細行分頁，每頁固定列數，合計只在最後一頁顯示（純函式）。 */
export function groupRowsForPrint(rows, perPage = 20) {
  const pageCount = Math.max(1, Math.ceil(rows.length / perPage));
  const pages = [];
  for (let i = 0; i < pageCount; i++) {
    const start = i * perPage;
    const end = start + perPage;
    pages.push({
      pageNo: i + 1,
      totalPages: pageCount,
      rows: rows.slice(start, end),
      showTotals: i === pageCount - 1,
    });
  }
  return { pages, showTotalsOnLast: true };
}

/** 月結帳單視圖：預覽、開立、標記已收/付、作廢、列印。 */
export async function renderStatements(element, params) {
  const typeSelect = el('select', {
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px' },
  },
    el('option', { value: 'customer' }, '客戶應收'),
    el('option', { value: 'supplier' }, '供應商應付'),
  );

  const partySelect = el('select', {
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px' },
  });

  const _now = new Date();
  const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;
  const { start, end } = periodFor(today);

  const startInput = el('input', {
    type: 'date', value: start,
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '120px' },
  });

  const endInput = el('input', {
    type: 'date', value: end,
    style: { padding: '6px 10px', fontSize: '14px', border: '1px solid #d8d4c8', borderRadius: '6px', width: '120px' },
  });

  const previewWrap = el('div', { id: 'statements-preview-wrap' });
  const listWrap = el('div', { id: 'statements-list-wrap', style: { marginTop: '32px' } });
  const errorBox = el('div', { class: 'field-error', style: { display: 'none', fontSize: '14px', marginBottom: '12px' } });
  const printBtn = el('button', {
    class: 'btn btn-primary',
    onclick: () => window.print(),
    style: { display: 'none' },
  }, '列印');

  const createBtn = el('button', {
    class: 'btn btn-primary',
    onclick: async () => {
      errorBox.style.display = 'none';
      const partyId = Number(partySelect.value);
      if (!partyId) {
        errorBox.textContent = '請先選擇對象';
        errorBox.style.display = 'block';
        return;
      }
      try {
        const label = `${endInput.value.slice(0, 7)} 月結`;
        await api.post('/api/statements', {
          type: typeSelect.value,
          party_id: partyId,
          period_start: startInput.value,
          period_end: endInput.value,
          label,
        });
        await Promise.all([loadPreview(), loadList()]);
      } catch (err) {
        errorBox.textContent = err.message || '產生對帳單失敗';
        errorBox.style.display = 'block';
      }
    },
  }, '產生對帳單');

  element.replaceChildren(
    el('h2', {}, '月結帳單'),
    el('div', {
      class: 'no-print',
      style: { display: 'flex', gap: '12px', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap' },
    },
      el('span', { style: { fontSize: '14px', color: '#6b6b6b' } }, '類型：'),
      typeSelect,
      el('span', { style: { fontSize: '14px', color: '#6b6b6b' } }, '對象：'),
      partySelect,
      el('span', { style: { fontSize: '14px', color: '#6b6b6b' } }, '起訖日：'),
      startInput,
      el('span', { style: { fontSize: '14px', color: '#6b6b6b', marginLeft: '4px' } }, '~'),
      endInput,
      createBtn,
      printBtn,
    ),
    errorBox,
    previewWrap,
    listWrap,
  );

  let parties = [];
  let settings = {};

  async function loadSettings() {
    try {
      settings = (await api.get('/api/settings')) || {};
    } catch {
      settings = {};
    }
  }

  async function loadParties() {
    try {
      parties = await api.get(`/api/${typeSelect.value}s`);
      partySelect.replaceChildren(...parties.map((p) => el('option', { value: p.id }, p.name)));
    } catch {
      // 靜默
    }
  }

  async function loadPreview() {
    if (!partySelect.value) {
      previewWrap.replaceChildren(el('div', { class: 'empty-state' }, '請先建立或選擇往來對象。'));
      printBtn.style.display = 'none';
      return;
    }

    const q = statementUrl({
      type: typeSelect.value,
      party_id: Number(partySelect.value),
      start: startInput.value,
      end: endInput.value,
    });

    try {
      const preview = await api.get(`/api/statements/preview?${q}`);
      renderPreview(preview);
      printBtn.style.display = 'inline-block';
    } catch (err) {
      previewWrap.replaceChildren(
        el('div', { class: 'field-error', style: { color: '#b3261e' } }, `預覽失敗：${err.message}`)
      );
      printBtn.style.display = 'none';
    }
  }

  const STATUS_LABEL = {
    draft: '草稿／已作廢',
    issued: '已開立（鎖定期間）',
    paid: '已結清（鎖定期間）',
  };

  async function loadList() {
    try {
      const rows = (await api.get('/api/statements')) || [];
      if (rows.length === 0) {
        listWrap.replaceChildren(
          el('h3', { class: 'no-print', style: { fontSize: '16px' } }, '已建立的對帳單'),
          el('div', { class: 'empty-state no-print' }, '尚無已建立的對帳單。'),
        );
        return;
      }

      const body = rows.map((s) => {
        const actions = [
          el('button', {
            class: 'btn btn-ghost',
            onclick: async () => {
              typeSelect.value = s.type;
              kind = s.type;
              await loadParties();
              partySelect.value = s.party_id;
              startInput.value = s.period_start;
              endInput.value = s.period_end;
              await loadPreview();
            },
          }, '預覽'),
        ];

        if (s.status === 'draft') {
          actions.push(
            el('button', {
              class: 'btn btn-primary',
              onclick: () => changeStatus(s.id, 'issued'),
            }, '開立'),
            el('button', {
              class: 'btn btn-danger',
              onclick: () => removeStatement(s.id),
            }, '刪除'),
          );
        } else if (s.status === 'issued') {
          actions.push(
            el('button', {
              class: 'btn btn-primary',
              onclick: () => changeStatus(s.id, 'paid'),
            }, s.type === 'customer' ? '標記已收款' : '標記已付款'),
            el('button', {
              class: 'btn btn-ghost',
              onclick: () => changeStatus(s.id, 'draft'),
            }, '作廢'),
          );
        } else if (s.status === 'paid') {
          actions.push(
            el('button', {
              class: 'btn btn-ghost',
              onclick: () => changeStatus(s.id, 'draft'),
            }, '作廢'),
          );
        }

        return el('tr', {},
          el('td', {}, s.doc_no),
          el('td', {}, s.type === 'customer' ? '客戶應收' : '供應商應付'),
          el('td', {}, s.label || '—'),
          el('td', {}, `${s.period_start} ~ ${s.period_end}`),
          el('td', {}, STATUS_LABEL[s.status] || s.status),
          el('td', { style: { display: 'flex', gap: '6px' } }, ...actions),
        );
      });

      listWrap.replaceChildren(
        el('div', { class: 'no-print' },
          el('h3', { style: { fontSize: '16px' } }, '已建立的對帳單'),
          el('table', {},
            el('thead', {},
              el('tr', {},
                el('th', {}, '單號'),
                el('th', {}, '類型'),
                el('th', {}, '標籤'),
                el('th', {}, '期間'),
                el('th', {}, '狀態'),
                el('th', {}, '操作'),
              )
            ),
            el('tbody', {}, ...body),
          ),
        )
      );
    } catch (err) {
      listWrap.replaceChildren(
        el('div', { class: 'field-error no-print' }, `載入對帳單清單失敗：${err.message}`)
      );
    }
  }

  async function changeStatus(id, status) {
    errorBox.style.display = 'none';
    try {
      await api.post(`/api/statements/${id}/status`, { status });
      await Promise.all([loadPreview(), loadList()]);
    } catch (err) {
      errorBox.textContent = err.message || '狀態更新失敗';
      errorBox.style.display = 'block';
    }
  }

  async function removeStatement(id) {
    if (!confirm('確定要刪除此對帳單嗎？')) return;
    errorBox.style.display = 'none';
    try {
      await api.del(`/api/statements/${id}`);
      await Promise.all([loadPreview(), loadList()]);
    } catch (err) {
      errorBox.textContent = err.message || '刪除失敗';
      errorBox.style.display = 'block';
    }
  }

  function renderPreview(preview) {
    const { header, rows = [], totals, overlaps = [] } = preview;

    const partyName = header.party?.name ?? '(未選擇)';
    const companyTitle = settings.company_name
      ? el('div', { style: { marginBottom: '12px' } },
          el('h3', { style: { margin: '0 0 4px 0', fontSize: '18px' } }, `${settings.company_name} — 月結對帳單`),
          el('div', { style: { fontSize: '12px', color: '#6b6b6b' } },
            [settings.company_tax_id && `統編：${settings.company_tax_id}`, settings.company_phone && `電話：${settings.company_phone}`, settings.company_address].filter(Boolean).join(' ｜ ')
          ),
        )
      : null;

    const infoRows = [
      el('tr', {}, el('td', { style: { fontWeight: '600' } }, '對象'), el('td', {}, partyName)),
      el('tr', {}, el('td', { style: { fontWeight: '600' } }, '期間'), el('td', {}, `${header.period_start} ~ ${header.period_end}`)),
      el('tr', {}, el('td', { style: { fontWeight: '600' } }, '幣別'), el('td', {}, totals.currency)),
    ];

    const tableHeader = kind === 'supplier'
      ? el('tr', {},
        el('th', {}, '日期'), el('th', {}, '單號'), el('th', {}, '品項'),
        el('th', { class: 'numeric' }, '數量'), el('th', { class: 'numeric' }, '單價'),
        el('th', { class: 'numeric' }, '未稅'), el('th', { class: 'numeric' }, '稅額'),
        el('th', { class: 'numeric' }, '含稅'), el('th', { class: 'numeric' }, '匯率'),
        el('th', { class: 'numeric' }, '台幣折算'),
      )
      : el('tr', {},
        el('th', {}, '日期'), el('th', {}, '單號'), el('th', {}, '品項'),
        el('th', { class: 'numeric' }, '數量'), el('th', { class: 'numeric' }, '單價'),
        el('th', { class: 'numeric' }, '未稅'), el('th', { class: 'numeric' }, '稅額'),
        el('th', { class: 'numeric' }, '含稅'),
      );

    const bodyRows = rows.map((r) => {
      const cells = [
        el('td', {}, r.date),
        el('td', {}, r.doc_no),
        el('td', {}, r.label),
        el('td', { class: 'numeric' }, r.qty),
        el('td', { class: 'numeric' }, r.unit_price != null ? money(r.unit_price) : '—'),
        el('td', { class: 'numeric' }, money(r.net)),
        el('td', { class: 'numeric' }, money(r.tax)),
        el('td', { class: 'numeric' }, money(r.gross)),
      ];
      if (kind === 'supplier') {
        cells.push(el('td', { class: 'numeric' }, r.rate != null ? r.rate.toFixed(2) : '—'));
        cells.push(el('td', { class: 'numeric' }, r.twd != null ? money(r.twd) : '—'));
      }
      return el('tr', {}, ...cells);
    });

    const totalsRow = el('tr', { class: 'total-row', style: { fontWeight: 'bold', borderTop: '2px solid #000' } },
      el('td', { colSpan: 3 }, '合計'),
      el('td', { class: 'numeric' }, ''),
      el('td', { class: 'numeric' }, ''),
      el('td', { class: 'numeric' }, money(totals.net)),
      el('td', { class: 'numeric' }, money(totals.tax)),
      el('td', { class: 'numeric' }, money(totals.gross)),
      ...(kind === 'supplier' ? [el('td', { class: 'numeric' }, ''), el('td', { class: 'numeric' }, money(totals.twd ?? 0))] : []),
    );

    const paidRow = el('tr', { class: 'total-row' },
      el('td', { colSpan: 3 }, kind === 'customer' ? '已收款' : '已付款'),
      el('td', { class: 'numeric' }, ''),
      el('td', { class: 'numeric' }, ''),
      el('td', { class: 'numeric' }, ''),
      el('td', { class: 'numeric' }, ''),
      el('td', { class: 'numeric' }, money(totals.paid)),
      ...(kind === 'supplier' ? [el('td', {}), el('td', {})] : []),
    );

    const balanceRow = el('tr', { class: 'total-row', style: { borderTop: '1px solid #000' } },
      el('td', { colSpan: 3 }, kind === 'customer' ? '應收餘額' : '應付餘額'),
      el('td', { class: 'numeric' }, ''),
      el('td', { class: 'numeric' }, ''),
      el('td', { class: 'numeric' }, ''),
      el('td', { class: 'numeric' }, ''),
      el('td', { class: 'numeric', style: { fontSize: '16px' } }, money(totals.balance)),
      ...(kind === 'supplier' ? [el('td', {}), el('td', {})] : []),
    );

    const overlapsHtml = overlaps.length > 0
      ? el('div', { class: 'no-print', style: { marginTop: '12px', color: '#b3261e', fontSize: '13px' } },
        `⚠ 與既有已開立對帳單重疊：${overlaps.map((o) => `${o.doc_no}（${o.period_start}~${o.period_end}）`).join('；')}`)
      : null;

    previewWrap.replaceChildren(
      companyTitle,
      el('table', { style: { width: '100%', borderCollapse: 'collapse', marginBottom: '16px' } },
        el('tbody', {},
          ...infoRows,
          el('tr', { style: { borderTop: '1px solid #000' } }, el('td', { colSpan: 2 }, ''))
        )
      ),
      el('table', { style: { width: '100%', borderCollapse: 'collapse' } },
        el('thead', {}, tableHeader),
        el('tbody', {}, ...bodyRows, totalsRow, paidRow, balanceRow),
      ),
      overlapsHtml,
    );
  }

  let kind = typeSelect.value;

  typeSelect.addEventListener('change', async () => {
    kind = typeSelect.value;
    await loadParties();
    await loadPreview();
  });

  partySelect.addEventListener('change', loadPreview);
  startInput.addEventListener('change', loadPreview);
  endInput.addEventListener('change', loadPreview);

  await loadSettings();
  await loadParties();
  await Promise.all([loadPreview(), loadList()]);
}

export async function render(element, params) {
  return renderStatements(element, params);
}

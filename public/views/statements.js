// 月結帳單頁與列印樣式（spec §8.7）。
import { api } from '../lib/api.mjs';
import { el, twdMoney, confirmDialog, partyOptionLabel } from '../lib/dom.mjs';
import { canWrite, isAdmin as roleIsAdmin } from '../lib/role.mjs';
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

/** 建立帳單摘要卡（純函式），供快速對帳使用。 */
export function buildStatementSummaryCards({ rows = [], totals = {} } = {}, type = 'customer') {
  const docCount = new Set((rows || []).map((r) => r.doc_id)).size;
  const paidLabel = type === 'supplier' ? '已付款' : '已收款';
  const balanceLabel = type === 'supplier' ? '應付餘額' : '應收餘額';
  const balance = Number(totals.closing_balance ?? totals.balance ?? 0);
  // 新口徑 totals.net/gross 已扣退貨（有 docs_gross）；舊快照維持原標籤。
  const netSuffix = totals.docs_gross != null ? '（扣退貨）' : '';
  // 全台幣化：供應商與客戶對帳單一律台幣分。
  return [
    { label: '單據數', value: String(docCount), tone: '' },
    { label: `未稅金額${netSuffix}`, value: twdMoney(totals.net ?? 0), tone: '' },
    { label: '稅額', value: twdMoney(totals.tax ?? 0), tone: '' },
    { label: `含稅金額${netSuffix}`, value: twdMoney(totals.gross ?? 0), tone: '' },
    { label: paidLabel, value: twdMoney(totals.paid ?? 0), tone: '' },
    { label: balanceLabel, value: twdMoney(balance), tone: balance > 0 ? 'danger' : '' },
  ];
}

/** 月結帳單視圖：設定 → 摘要卡 → 明細 → 操作，快速對帳優先、可列印。 */
export async function renderStatements(element, params) {
  const typeSelect = el('select', { style: { minWidth: '140px' } },
    el('option', { value: 'customer' }, '客戶應收'),
    el('option', { value: 'supplier' }, '供應商應付'),
  );

  const partySelect = el('select', { style: { minWidth: '180px' } });

  const _now = new Date();
  const today = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;
  const { start, end } = periodFor(today);
  const monthInput = el('input', { type: 'month', value: end.slice(0, 7), style: { width: '150px' } });
  const startInput = el('input', { type: 'date', value: start, style: { width: '150px' } });
  const endInput = el('input', { type: 'date', value: end, style: { width: '150px' } });

  const previewWrap = el('div', { id: 'statements-preview-wrap' });
  const listWrap = el('div', { id: 'statements-list-wrap', class: 'section', style: { marginTop: '32px' } });
  const errorBox = el('div', { class: 'field-error', style: { display: 'none', marginBottom: '12px' } });

  const previewBtn = el('button', { class: 'btn btn-ghost', onclick: () => loadPreview() }, '載入預覽');
  const printBtn = el('button', { class: 'btn btn-ghost', onclick: () => window.print(), style: { display: 'none' } }, '列印');
  const createBtn = el('button', { class: 'btn btn-primary', onclick: () => createDraft() }, '產生對帳單');

  // N-4：結清可指定收款日期與方式（預設今天／未指定方式）。
  // 日期落入關帳期間時後端擋下並提示改日期，不必解鎖。
  const settleDateInput = el('input', { type: 'date', value: today, style: { width: '150px' }, 'aria-label': '結清收款日期' });
  const settleMethodSelect = el('select', { style: { width: '170px' }, 'aria-label': '結清方式' },
    el('option', { value: '' }, '方式（未指定）'),
    el('option', { value: 'transfer' }, '匯款'),
    el('option', { value: 'cash' }, '現金'),
    el('option', { value: 'check' }, '支票'),
    el('option', { value: 'other' }, '其他'));
  const settleCheckNoInput = el('input', { type: 'text', placeholder: '票號（支票必填）', style: { width: '150px', display: 'none' } });
  const settleCheckDueInput = el('input', { type: 'date', 'aria-label': '支票到期日', style: { width: '150px', display: 'none' } });
  settleMethodSelect.addEventListener('change', () => {
    const isCheck = settleMethodSelect.value === 'check';
    settleCheckNoInput.style.display = isCheck ? '' : 'none';
    settleCheckDueInput.style.display = isCheck ? '' : 'none';
  });
  function settleOpts() {
    return {
      paid_date: settleDateInput.value || null,
      method: settleMethodSelect.value || null,
      check_no: settleMethodSelect.value === 'check' ? settleCheckNoInput.value.trim() || null : null,
      check_due_date: settleMethodSelect.value === 'check' ? settleCheckDueInput.value || null : null,
    };
  }

  element.replaceChildren(
    el('div', { class: 'toolbar no-print' },
      toolbarGroup('類型', typeSelect),
      toolbarGroup('對象', partySelect),
      toolbarGroup('年月', monthInput),
      toolbarGroup('起日', startInput),
      toolbarGroup('迄日', endInput),
      el('div', { class: 'toolbar-spacer' }),
      previewBtn,
      ...(canWrite() ? [createBtn] : []),
      printBtn,
    ),
    ...(canWrite() ? [el('div', { class: 'toolbar no-print' },
      toolbarGroup('結清收款日期', settleDateInput),
      toolbarGroup('結清方式', settleMethodSelect),
      settleCheckNoInput,
      settleCheckDueInput,
      el('span', { style: { fontSize: '12px', color: 'var(--muted)' } },
        '標記已收/付款時依此日期與方式入帳；日期在關帳期間內會提示改日期，不必解鎖。'),
    )] : []),
    errorBox,
    previewWrap,
    listWrap,
  );

  let parties = [];
  let statements = [];
  let settings = {};
  let kind = typeSelect.value;
  let selectedStatement = null;
  let lastPreview = null;
  let isAdmin = false;

  const STATUS_LABEL = {
    draft: '草稿（未定版，數字可能變動）',
    issued: '已開立（鎖定期間）',
    paid: '已結清（鎖定期間）',
    void: '已作廢',
  };
  const STATUS_BADGE = {
    draft: 'badge badge-muted',
    issued: 'badge badge-warn',
    paid: 'badge badge-ok',
    void: 'badge badge-muted',
  };

  function clearError() {
    errorBox.style.display = 'none';
    errorBox.textContent = '';
  }

  function showError(msg) {
    errorBox.textContent = msg || '操作失敗';
    errorBox.style.display = 'block';
  }

  function syncMonthFromEnd() {
    if (/^\d{4}-\d{2}-\d{2}$/.test(endInput.value)) monthInput.value = endInput.value.slice(0, 7);
  }

  function syncSelectedStatement() {
    const partyId = Number(partySelect.value);
    selectedStatement = statements.find((s) =>
      s.type === typeSelect.value
      && Number(s.party_id) === partyId
      && s.period_start === startInput.value
      && s.period_end === endInput.value
    ) || null;
  }

  async function loadSettings() {
    try { settings = (await api.get('/api/settings')) || {}; } catch { settings = {}; }
  }

  async function loadParties() {
    try {
      parties = await api.get(`/api/${typeSelect.value}s`);
      partySelect.replaceChildren(...parties.map((p) => el('option', { value: p.id }, partyOptionLabel(p))));
    } catch {
      parties = [];
      partySelect.replaceChildren();
    }
  }

  async function loadList() {
    try {
      statements = (await api.get('/api/statements')) || [];
      syncSelectedStatement();
      renderList();
    } catch (err) {
      listWrap.replaceChildren(el('div', { class: 'field-error no-print' }, `載入對帳單清單失敗：${err.message}`));
    }
  }

  async function loadPreview() {
    clearError();
    if (!partySelect.value) {
      lastPreview = null;
      printBtn.style.display = 'none';
      previewWrap.replaceChildren(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '請先選擇對象'),
          el('div', { class: 'empty-state-desc' }, '選擇類型、對象與期間後，即可預覽對帳明細。'),
        )
      );
      return;
    }

    const q = statementUrl({
      type: typeSelect.value,
      party_id: Number(partySelect.value),
      start: startInput.value,
      end: endInput.value,
    });

    try {
      lastPreview = await api.get(`/api/statements/preview?${q}`);
      syncSelectedStatement();
      renderPreview(lastPreview);
      renderList();
      printBtn.style.display = 'inline-flex';
    } catch (err) {
      lastPreview = null;
      printBtn.style.display = 'none';
      previewWrap.replaceChildren(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '預覽失敗'),
          el('div', { class: 'empty-state-desc' }, err.message),
        )
      );
    }
  }

  // 冪等鍵：同一組建立參數重送沿用同鍵（逾時重試回原對帳單），參數改變才換鍵。
  let createKey = null;
  let createKeyParams = '';
  let creating = false;
  async function createDraft() {
    if (creating) return;
    clearError();
    const partyId = Number(partySelect.value);
    if (!partyId) return showError('請先選擇對象');
    const label = `${endInput.value.slice(0, 7)} 月結`;
    const payload = {
      type: typeSelect.value,
      party_id: partyId,
      period_start: startInput.value,
      period_end: endInput.value,
      label,
    };
    const paramsKey = JSON.stringify(payload);
    if (paramsKey !== createKeyParams) {
      createKey = crypto.randomUUID();
      createKeyParams = paramsKey;
    }
    creating = true;
    createBtn.disabled = true;
    try {
      await api.post('/api/statements', payload, { 'Idempotency-Key': createKey });
      createKey = null;
      createKeyParams = '';
      await loadList();
      await loadPreview();
    } catch (err) {
      showError(err.message || '產生對帳單失敗');
    } finally {
      creating = false;
      createBtn.disabled = false;
    }
  }

  async function changeStatus(id, status) {
    clearError();
    try {
      await api.post(`/api/statements/${id}/status`, {
        status, ...(status === 'paid' ? settleOpts() : {}),
      });
      await loadList();
      await loadPreview();
    } catch (err) {
      showError(err.message || '狀態更新失敗');
    }
  }

  async function removeStatement(id) {
    const ok = await confirmDialog({
      title: '刪除對帳單',
      message: '確定要刪除此對帳單嗎？',
      confirmText: '確認刪除',
      danger: true,
    });
    if (!ok) return;
    clearError();
    try {
      await api.del(`/api/statements/${id}`);
      selectedStatement = null;
      await loadList();
      await loadPreview();
    } catch (err) {
      showError(err.message || '刪除失敗');
    }
  }

  function actionButtons(s) {
    const actions = [
      el('button', {
        class: 'btn btn-ghost btn-sm',
        onclick: async () => {
          typeSelect.value = s.type;
          kind = s.type;
          await loadParties();
          partySelect.value = String(s.party_id);
          startInput.value = s.period_start;
          endInput.value = s.period_end;
          syncMonthFromEnd();
          selectedStatement = s;
          await loadPreview();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        },
      }, '預覽'),
    ];
    if (s.status === 'draft' && canWrite()) {
      actions.push(
        el('button', { class: 'btn btn-primary btn-sm', onclick: () => changeStatus(s.id, 'issued') }, '開立'),
        ...(isAdmin ? [el('button', { class: 'btn btn-danger btn-sm', onclick: () => removeStatement(s.id) }, '刪除')] : []),
      );
    } else if (s.status === 'issued' && canWrite()) {
      actions.push(
        el('button', { class: 'btn btn-primary btn-sm', onclick: () => changeStatus(s.id, 'paid') }, s.type === 'customer' ? '標記已收款' : '標記已付款'),
        ...(isAdmin ? [el('button', { class: 'btn btn-ghost btn-sm', onclick: () => changeStatus(s.id, 'void') }, '作廢')] : []),
      );
    } else if (s.status === 'paid' && isAdmin) {
      actions.push(el('button', { class: 'btn btn-ghost btn-sm', onclick: () => changeStatus(s.id, 'void') }, '作廢'));
    }
    return actions;
  }

  function renderList() {
    if (statements.length === 0) {
      listWrap.replaceChildren(
        el('div', { class: 'section-header no-print' }, el('h3', { class: 'section-title' }, '已建立的對帳單')),
        el('div', { class: 'empty-state no-print' }, el('div', { class: 'empty-state-desc' }, '尚無已建立的對帳單。')),
      );
      return;
    }

    const body = statements.map((s) => {
      const isSelected = selectedStatement && Number(selectedStatement.id) === Number(s.id);
      return el('tr', { class: isSelected ? 'row-selected' : '' },
        el('td', { class: 'mono', style: { fontSize: '13px' } }, s.doc_no),
        el('td', {}, el('span', { class: s.type === 'customer' ? 'badge badge-ok' : 'badge badge-muted' }, s.type === 'customer' ? '客戶應收' : '供應商應付')),
        el('td', {}, s.label || '—'),
        el('td', { style: { fontSize: '13px', whiteSpace: 'nowrap' } }, `${s.period_start} ~ ${s.period_end}`),
        el('td', {}, el('span', { class: STATUS_BADGE[s.status] || 'badge badge-muted' }, STATUS_LABEL[s.status] || s.status)),
        el('td', {}, el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } }, ...actionButtons(s))),
      );
    });

    listWrap.replaceChildren(
      el('div', { class: 'section-header no-print' }, el('h3', { class: 'section-title' }, '已建立的對帳單')),
      el('div', { class: 'table-wrap no-print' },
        el('table', {},
          el('thead', {}, el('tr', {},
            el('th', {}, '單號'), el('th', {}, '類型'), el('th', {}, '標籤'),
            el('th', {}, '期間'), el('th', {}, '狀態'), el('th', {}, '操作'),
          )),
          el('tbody', {}, ...body),
        )
      ),
    );
  }

  function renderPreview(preview) {
    const { header, rows = [], returns: returnRows = [], entries = [], totals, overlaps = [] } = preview;
    const partyName = header.party?.name ?? '(未選擇)';
    const summaryCards = buildStatementSummaryCards({ rows, totals }, kind);
    const status = selectedStatement?.status;
    const statusNode = status
      ? el('span', { class: STATUS_BADGE[status] || 'badge badge-muted' }, STATUS_LABEL[status] || status)
      : el('span', { class: 'badge badge-muted' }, '尚未建立對帳單');

    const actionBar = el('div', { class: 'no-print', style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', margin: '16px 0 0' } },
      el('span', { style: { fontSize: '13px', color: 'var(--muted)', marginRight: '4px' } }, '操作：'),
      ...(canWrite() ? [el('button', { class: 'btn btn-primary btn-sm', onclick: () => createDraft() }, '產生對帳單')] : []),
      ...(canWrite() ? [el('button', { class: 'btn btn-ghost btn-sm', onclick: () => selectedStatement && changeStatus(selectedStatement.id, 'issued'), disabled: !selectedStatement || selectedStatement.status !== 'draft' }, '開立')] : []),
      ...(canWrite() ? [el('button', { class: 'btn btn-ghost btn-sm', onclick: () => selectedStatement && changeStatus(selectedStatement.id, 'paid'), disabled: !selectedStatement || selectedStatement.status !== 'issued' }, kind === 'customer' ? '標記已收款' : '標記已付款')] : []),
      ...(roleIsAdmin() ? [el('button', { class: 'btn btn-ghost btn-sm', onclick: () => selectedStatement && changeStatus(selectedStatement.id, 'void'), disabled: !selectedStatement || selectedStatement.status === 'void' }, '作廢')] : []),
      el('button', { class: 'btn btn-ghost btn-sm', onclick: () => window.print() }, '列印'),
      el('span', { style: { marginLeft: 'auto', fontSize: '13px', color: 'var(--muted)' } }, selectedStatement ? `目前帳單：${selectedStatement.doc_no}` : '目前為期間預覽'),
    );

    const draftBanner = (!selectedStatement || selectedStatement.status === 'draft')
      ? el('div', { class: 'no-print', style: { marginTop: '14px', padding: '12px 14px', background: 'var(--warning-soft, #fff7e0)', border: '1px solid var(--warning, #d9a400)', fontSize: '13px', fontWeight: '600', borderRadius: 'var(--radius)' } },
        selectedStatement
          ? '草稿未定版，數字可能變動：期間內單據異動會即時反映於此草稿，開立後才凍結快照。'
          : '預覽未定版，數字可能變動：尚未建立對帳單，期間內單據異動會即時反映。')
      : null;

    const summaryGrid = el('div', {
      class: 'stat-grid statement-summary-grid no-print',
      style: { margin: '16px 0' },
    }, ...summaryCards.map((card) => el('div', { class: `stat-card ${card.tone === 'danger' ? 'is-danger' : ''}`.trim() },
      el('div', { class: 'stat-label' }, el('span', {}, card.label)),
      el('div', { class: 'stat-value', style: { fontSize: '24px' } }, card.value),
    )));

    const tableHeader = el('tr', {},
      el('th', {}, '單號'), el('th', {}, '日期'), el('th', {}, '品項'),
      el('th', { class: 'numeric' }, '未稅 (TWD)'), el('th', { class: 'numeric' }, '稅額 (TWD)'),
      el('th', { class: 'numeric' }, '含稅 (TWD)'),
    );

    const bodyRows = rows.map((r) => {
      const cells = [
        el('td', { class: 'mono', style: { fontSize: '13px', whiteSpace: 'nowrap' } }, r.doc_no),
        el('td', { style: { whiteSpace: 'nowrap' } }, r.date),
        el('td', {}, r.label),
        el('td', { class: 'numeric' }, twdMoney(r.net)),
        el('td', { class: 'numeric' }, twdMoney(r.tax)),
        el('td', { class: 'numeric' }, twdMoney(r.gross)),
      ];
      return el('tr', {}, ...cells);
    });

    const totalsRow = el('tr', { class: 'total-row' },
      el('td', { colSpan: 3, style: { fontWeight: '700' } }, '合計'),
      el('td', { class: 'numeric' }, twdMoney(totals.net)),
      el('td', { class: 'numeric' }, twdMoney(totals.tax)),
      el('td', { class: 'numeric', style: { fontWeight: '700' } }, twdMoney(totals.gross)),
    );
    const paidRow = el('tr', { class: 'total-row' },
      el('td', { colSpan: 3 }, kind === 'customer' ? '已收款' : '已付款'),
      el('td', {}), el('td', {}),
      el('td', { class: 'numeric' }, twdMoney(totals.paid ?? 0)),
    );
    const balanceRow = el('tr', { class: 'total-row balance-row' },
      el('td', { colSpan: 3, style: { fontWeight: '700' } }, kind === 'customer' ? '應收餘額' : '應付餘額'),
      el('td', {}), el('td', {}),
      el('td', { class: 'numeric', style: { fontWeight: '700', fontSize: '15px', color: Number(totals.balance) > 0 ? 'var(--danger)' : 'var(--ink)' } }, twdMoney(totals.balance)),
    );

    const returnsHtml = returnRows.length > 0
      ? el('div', { style: { marginTop: '14px' } },
        el('h4', { style: { margin: '0 0 8px', fontSize: '14px' } },
          `期間退貨（合計 ${twdMoney(totals.returns_gross ?? 0)}，待處理 ${twdMoney(totals.pending_returns ?? 0)}；已自上方合計扣減；沖抵亦反映於已收／已付，餘額不重複扣減）`),
        el('div', { class: 'table-wrap' }, el('table', {},
          el('thead', {}, el('tr', {},
            el('th', {}, '退貨單號'), el('th', {}, '日期'),
            el('th', { class: 'numeric' }, '含稅金額'), el('th', {}, '結算'),
            el('th', { class: 'numeric' }, '待處理'), el('th', {}, '折讓單號'))),
          el('tbody', {}, ...returnRows.map((r) => el('tr', {},
            el('td', { class: 'mono', style: { fontSize: '13px' } }, r.doc_no),
            el('td', {}, r.date),
            el('td', { class: 'numeric' }, twdMoney(r.total_twd)),
            el('td', {}, { offset: '沖抵餘額', refund: '退款', pending: '待處理' }[r.settlement] ?? r.settlement),
            el('td', { class: 'numeric' }, Number(r.pending_amount_twd) > 0 ? twdMoney(r.pending_amount_twd) : '—'),
            el('td', { class: 'mono', style: { fontSize: '13px' } }, r.allowance_no ?? '未回填')))))))
      : null;

    // L3：逐筆流水（期初＋單據－退貨－收付款＋退款＝期末），畫面與列印同一份。
    const entriesHtml = entries.length > 0
      ? el('div', { style: { marginTop: '14px' } },
        el('h4', { style: { margin: '0 0 8px', fontSize: '14px' } },
          `往來流水（期初 ${twdMoney(totals.opening_balance ?? 0)} ＋ 本期單據 ${twdMoney(totals.docs_gross ?? totals.gross ?? 0)} － 退貨 ${twdMoney(totals.returns_gross ?? 0)} － ${kind === 'customer' ? '收款' : '付款'} ${twdMoney(totals.payments_total ?? 0)}${Number(totals.refunds_total ?? 0) > 0 ? ` ＋ 退款 ${twdMoney(totals.refunds_total)}` : ''} ＝ 期末 ${twdMoney(totals.closing_balance ?? totals.balance ?? 0)}）`),
        el('div', { class: 'table-wrap' }, el('table', {},
          el('thead', {}, el('tr', {},
            el('th', {}, '日期'), el('th', {}, '類型'), el('th', {}, '單號'),
            el('th', { class: 'numeric' }, '增加'), el('th', { class: 'numeric' }, '減少'),
            el('th', { class: 'numeric' }, '餘額'))),
          el('tbody', {}, ...entries.map((entry) => el('tr', {
            class: entry.type === 'opening' ? 'total-row' : '',
          },
            el('td', { style: { whiteSpace: 'nowrap' } }, entry.date ?? '—'),
            el('td', {}, entry.label),
            el('td', { class: 'mono', style: { fontSize: '13px' } }, entry.doc_no ?? '—'),
            el('td', { class: 'numeric' }, entry.type !== 'opening' && Number(entry.amount) > 0 ? twdMoney(entry.amount) : '—'),
            el('td', { class: 'numeric' }, entry.type !== 'opening' && Number(entry.amount) < 0 ? twdMoney(-entry.amount) : '—'),
            el('td', { class: 'numeric', style: { fontWeight: '600' } }, twdMoney(entry.balance))))),
          el('tfoot', {}, el('tr', { class: 'total-row balance-row' },
            el('td', { colSpan: 5, style: { fontWeight: '700' } }, kind === 'customer' ? '期末應收餘額' : '期末應付餘額'),
            el('td', { class: 'numeric', style: { fontWeight: '700' } }, twdMoney(totals.closing_balance ?? totals.balance ?? 0)))))))
      : null;

    const overlapsHtml = overlaps.length > 0
      ? el('div', { class: 'no-print', style: { marginTop: '14px', padding: '12px 14px', background: 'var(--danger-soft)', border: '1px solid var(--danger)', color: 'var(--danger)', fontSize: '13px', fontWeight: '600', borderRadius: 'var(--radius)' } },
        `⚠ 與既有已開立對帳單重疊：${overlaps.map((o) => `${o.doc_no}（${o.period_start}~${o.period_end}）`).join('；')}。請確認期間，避免重複對帳。`)
      : null;

    previewWrap.replaceChildren(
      el('div', { class: 'card', style: { padding: '24px' } },
        el('div', { class: 'statement-header' },
          el('div', {},
            el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '6px' } },
              el('h3', { style: { margin: 0, fontSize: '20px', fontWeight: '700', color: 'var(--ink)' } },
                settings.company_name ? `${settings.company_name} — 月結對帳單` : '月結對帳單'),
              statusNode,
            ),
            el('div', { style: { fontSize: '13px', color: 'var(--muted)' } },
              [settings.company_tax_id && `統編 ${settings.company_tax_id}`, settings.company_phone && `電話 ${settings.company_phone}`, settings.company_address].filter(Boolean).join(' · ') || '快速對帳預覽，可直接列印'),
            ),
          el('div', { class: 'statement-meta' },
            el('div', {}, el('span', { class: 'statement-meta-label' }, '對象'), partyName),
            el('div', {}, el('span', { class: 'statement-meta-label' }, '期間'), `${header.period_start} ~ ${header.period_end}`),
            el('div', {}, el('span', { class: 'statement-meta-label' }, '幣別'), totals.currency || 'TWD'),
          ),
        ),
        summaryGrid,
        draftBanner,
        overlapsHtml,
        entriesHtml,
        returnsHtml,
        rows.length === 0
          ? el('div', { class: 'empty-state', style: { marginTop: '16px' } }, el('div', { class: 'empty-state-desc' }, '此期間無交易明細。'))
          : el('div', { class: 'table-wrap', style: { marginTop: '8px' } },
            el('table', {},
              el('thead', {}, tableHeader),
              el('tbody', {}, ...bodyRows, totalsRow, paidRow, balanceRow),
            )
          ),
        actionBar,
      )
    );
  }

  typeSelect.addEventListener('change', async () => {
    kind = typeSelect.value;
    selectedStatement = null;
    await loadParties();
    await loadPreview();
  });
  partySelect.addEventListener('change', async () => { selectedStatement = null; await loadPreview(); });
  startInput.addEventListener('change', async () => { syncMonthFromEnd(); selectedStatement = null; await loadPreview(); });
  endInput.addEventListener('change', async () => { syncMonthFromEnd(); selectedStatement = null; await loadPreview(); });
  monthInput.addEventListener('change', async () => {
    if (!/^\d{4}-\d{2}$/.test(monthInput.value)) return;
    const p = periodFor(`${monthInput.value}-25`);
    startInput.value = p.start;
    endInput.value = p.end;
    selectedStatement = null;
    await loadPreview();
  });

  isAdmin = (await api.get('/api/auth/me').catch(() => null))?.user?.role === 'admin';
  await loadSettings();
  await loadParties();
  await Promise.all([loadPreview(), loadList()]);
}

function toolbarGroup(label, control) {
  return el('div', { class: 'toolbar-group' },
    el('span', { class: 'toolbar-label' }, label),
    control,
  );
}

export async function render(element, params) {
  return renderStatements(element, params);
}

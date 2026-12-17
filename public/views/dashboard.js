// 總覽頁（spec §8.2）。
import { api } from '../lib/api.mjs';
import { el, mount, twdMoney } from '../lib/dom.mjs';
import { periodFor } from '../../shared/domain.mjs';

function ymOfDate(dateStr) {
  return String(dateStr || '').slice(0, 7);
}

function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function representativeDayForPeriodMonth(ym) {
  // 以該月 25 日作為代表日，可穩定落在「截至該月 25 日」的帳務期間。
  return `${ym}-25`;
}

/** 將 dashboard 資料轉成四張卡片（純函式，可測）。 */
export function buildDashboardCards(d) {
  const {
    period, purchases, sales, gross_profit, margin, receivable, receivable_all,
    notes_receivable, exposure, notes_receivable_all, exposure_all, notes_overdue_all,
  } = d;
  const range = `${period.start.slice(5).replace('-', '/')} – ${period.end.slice(5).replace('-', '/')}`;
  const label = period.label || `${period.end.slice(0, 7)} 月結`;

  // 進貨總額使用 TWD 總成本（total_cost_twd），因為進貨一律台幣計價
  // D1：唯讀角色的進貨總額、毛利、毛利率為 null（遮蔽），顯示「—」。
  const purchaseNetTwd = purchases.net_twd;

  return [
    { label: '進貨總額', periodLabel: label, range, value: purchaseNetTwd == null ? '—' : twdMoney(purchaseNetTwd), subtitle: `${purchases.count} 筆進貨（未稅，台幣總成本，扣進貨退貨）`, tone: '' },
    { label: '銷貨總額', periodLabel: label, range, value: twdMoney(sales.net), subtitle: `${sales.count} 筆銷貨（未稅，扣銷貨退貨）`, tone: 'is-accent' },
    { label: '毛利', periodLabel: label, range, value: gross_profit == null ? '—' : twdMoney(gross_profit), subtitle: margin == null ? '毛利率 —' : `毛利率 ${margin}%`, tone: gross_profit != null && gross_profit < 0 ? 'is-danger' : '' },
    {
      label: '本期總曝險', periodLabel: label, range,
      value: twdMoney(exposure ?? receivable),
      subtitle: `應收帳款 ${twdMoney(receivable)}＋應收票據（未兌現）${twdMoney(notes_receivable ?? 0)}`
        + `；全部曝險 ${twdMoney(exposure_all ?? receivable_all ?? receivable)}`
        + `（帳款 ${twdMoney(receivable_all ?? receivable)}＋票據 ${twdMoney(notes_receivable_all ?? 0)}）`
        + (Number(notes_overdue_all ?? 0) > 0 ? `；逾期未兌現 ${twdMoney(notes_overdue_all)}` : ''),
      tone: Number(exposure ?? receivable) > 0 ? 'is-warn' : '',
    },
  ];
}

/** 總覽視圖：四張卡 + 最近進貨/銷貨 + 低庫存清單。 */
export async function renderDashboard(element, params) {
  const _nowPeriod = periodFor(todayYmd());
  const monthInput = el('input', { id: 'dashboard-month', type: 'month', value: ymOfDate(_nowPeriod.end), style: { width: '150px' } });
  const prevBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '← 上期');
  const nextBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '下期 →');
  const thisBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '本期');
  const periodLabel = el('span', { style: { fontSize: '13px', color: 'var(--muted)' } }, '');

  const toolbar = el('div', { class: 'toolbar', style: { marginBottom: '16px' } },
    el('div', { class: 'toolbar-group' },
      el('label', { class: 'toolbar-label', for: 'dashboard-month' }, '帳務期間月份'),
      prevBtn,
      monthInput,
      nextBtn,
      thisBtn,
    ),
    el('div', { class: 'toolbar-spacer' }),
    periodLabel,
  );

  const cardsWrap = el('div', { class: 'stat-grid' });
  const recentWrap = el('section', { class: 'section' });
  const lowStockWrap = el('section', { class: 'section' });
  const seedWarningWrap = el('div', {});
  const periodCloseWrap = el('div', {});

  const agingWrap = el('section', { class: 'section' });
  const creditWrap = el('section', { class: 'section' });
  const returnsWrap = el('section', { class: 'section' });
  element.replaceChildren(toolbar, seedWarningWrap, periodCloseWrap, cardsWrap, returnsWrap, recentWrap, creditWrap, agingWrap, lowStockWrap);

  let dashboard = null;
  let recentPurchases = [];
  let recentSales = [];
  let lowStockProducts = [];
  let lowStockTotal = 0;

  function selectedToday() {
    return representativeDayForPeriodMonth(monthInput.value || ymOfDate(_nowPeriod.end));
  }

  async function load() {
    cardsWrap.replaceChildren(el('div', { class: 'empty-state', style: { gridColumn: '1 / -1' } }, el('div', { class: 'empty-state-desc' }, '載入中…')));
    try {
      const today = selectedToday();
      const [dash, purchases, sales, lowProducts] = await Promise.all([
        api.get(`/api/dashboard?today=${today}`),
        api.getPage('/api/purchases?page=1&page_size=5'),
        api.getPage('/api/sales?page=1&page_size=5'),
        api.getPage('/api/products?low=true&page=1&page_size=50'),
      ]);
      dashboard = dash;
      monthInput.value = ymOfDate(dashboard.period.end);
      periodLabel.textContent = `${dashboard.period.label}（${dashboard.period.start} ～ ${dashboard.period.end}）`;
      recentPurchases = purchases.rows;
      recentSales = sales.rows;
      lowStockProducts = lowProducts.rows;
      lowStockTotal = lowProducts.meta?.total ?? lowStockProducts.length;

      renderCards();
      renderReturns();
      renderSeedWarning();
      renderPeriodClose();
      renderRecent();
      renderLowStock();
      renderCredit();
      renderAging();
    } catch (err) {
      element.replaceChildren(
        toolbar,
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '載入失敗'),
          el('div', { class: 'empty-state-desc' }, err.message),
        )
      );
    }
  }

  // F1：總覽顯示目前關帳狀態。
  function renderPeriodClose() {
    const through = dashboard?.period_close?.closed_through;
    if (!through) {
      periodCloseWrap.replaceChildren();
      return;
    }
    periodCloseWrap.replaceChildren(
      el('div', { style: { marginBottom: '16px', padding: '12px 16px', border: '1px solid var(--warning)', background: 'var(--warning-soft)', borderRadius: '8px', fontSize: '13px' } },
        el('strong', {}, `期間已關帳至 ${through}`),
        '（含當日以前進貨/銷貨/退貨/調整/收付款不可建、改、刪；解鎖請至設定頁，由管理者填寫原因）'),
    );
  }

  // D2：資料庫仍含示範資料時，每次載入總覽頁都要顯示警示（含已鎖定對帳單）。
  function renderSeedWarning() {
    const warning = dashboard?.demo_seed_warning;
    if (!warning?.present) {
      seedWarningWrap.replaceChildren();
      return;
    }
    const c = warning.counts;
    const locked = (warning.locked_statements || []).map((stmt) =>
      `${stmt.doc_no}（${stmt.period_start}～${stmt.period_end}，${stmt.status}）`).join('、');
    seedWarningWrap.replaceChildren(
      el('div', { style: { marginBottom: '16px', padding: '12px 16px', border: '1px solid var(--warning)', background: 'var(--warning-soft)', borderRadius: '8px' } },
        el('div', { style: { fontWeight: '700', marginBottom: '4px' } }, '資料庫含有示範資料，請清除後再正式使用'),
        el('div', { style: { fontSize: '13px' } },
          `示範商品 ${c.products} 筆、供應商 ${c.suppliers} 筆、客戶 ${c.customers} 筆、進貨 ${c.purchases} 筆、銷貨 ${c.sales} 筆、對帳單 ${c.statements} 筆。`
          + (locked ? `已開立的示範對帳單：${locked}。` : '')
          + '清除指令：node scripts/clear-seed.mjs（清除前會自動備份）。'),
      ),
    );
  }

  function renderCards() {
    const cards = buildDashboardCards(dashboard);
    cardsWrap.replaceChildren(...cards.map((card) =>
      el('div', { class: `stat-card ${card.tone}`.trim() },
        el('div', { class: 'stat-label' },
          el('span', {}, card.label),
          el('span', { class: 'stat-label-range' }, card.range),
        ),
        el('div', { class: 'stat-value' }, card.value),
        el('div', { class: 'stat-meta' }, card.subtitle),
      )
    ));
  }

  function renderReturns() {
    const r = dashboard?.returns;
    if (!r || Number(r.count ?? 0) === 0) {
      returnsWrap.replaceChildren();
      return;
    }
    const fmt = (v) => (v == null ? '—' : twdMoney(v));
    returnsWrap.replaceChildren(
      el('div', { class: 'section-header' },
        el('h2', { class: 'section-title' }, '本期退貨折讓'),
        el('button', { class: 'btn btn-ghost btn-sm', onclick: () => { location.hash = '#/returns'; } }, '查看退貨單')),
      el('div', { style: { fontSize: '14px', display: 'flex', gap: '24px', flexWrap: 'wrap' } },
        el('span', {}, `銷貨退貨 ${fmt(r.sales_return_total)}`),
        el('span', {}, `進貨退貨 ${fmt(r.purchase_return_total)}`),
        el('span', { style: Number(r.pending_total) > 0 ? { color: 'var(--danger)', fontWeight: '700' } : {} },
          `待處理（待退款） ${fmt(r.pending_total)}`),
        el('span', { style: { color: 'var(--muted)' } }, `共 ${r.count} 張退貨單`)),
    );
  }

  function renderRecent() {
    const header = el('div', { class: 'section-header' },
      el('h2', { class: 'section-title' }, '最近交易'),
      el('span', { style: { fontSize: '12px', color: 'var(--muted)' } }, '顯示最新 8 筆（不受期間篩選）'),
    );

    if (recentPurchases.length === 0 && recentSales.length === 0) {
      recentWrap.replaceChildren(
        header,
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '尚無交易紀錄'),
          el('div', { class: 'empty-state-desc' }, '新增進貨或銷貨後，最近紀錄會顯示在這裡。'),
        ),
      );
      return;
    }

    const combined = [
      ...recentPurchases.map((p) => ({
        kind: '進貨',
        kindClass: 'badge badge-muted',
        date: p.date,
        doc_no: p.doc_no,
        party: p.supplier_name,
        amount: p.total_cost_twd == null ? '—' : twdMoney(p.total_cost_twd),
        hash: `#/purchases/${p.id}`,
      })),
      ...recentSales.map((s) => ({
        kind: '銷貨',
        kindClass: 'badge badge-ok',
        date: s.date,
        doc_no: s.doc_no,
        party: s.customer_name,
        amount: twdMoney(s.total_twd),
        hash: `#/sales/${s.id}`,
      })),
    ].sort((a, b) => b.date.localeCompare(a.date) || b.doc_no.localeCompare(a.doc_no)).slice(0, 8);

    recentWrap.replaceChildren(
      header,
      el('div', { class: 'table-wrap' },
        el('table', {},
          el('thead', {},
            el('tr', {},
              el('th', {}, '類型'),
              el('th', {}, '日期'),
              el('th', {}, '單號'),
              el('th', {}, '對象'),
              el('th', { class: 'numeric' }, '金額（TWD）'),
            )
          ),
          el('tbody', {},
            ...combined.map((row) => el('tr', {
              style: { cursor: 'pointer' },
              onclick: () => { location.hash = row.hash; },
            },
              el('td', {}, el('span', { class: row.kindClass }, row.kind)),
              el('td', {}, row.date),
              el('td', { class: 'mono', style: { fontSize: '13px' } }, row.doc_no),
              el('td', {}, row.party ?? '—'),
              el('td', { class: 'numeric' }, row.amount),
            ))
          )
        )
      )
    );
  }

  function renderLowStock() {
    const header = el('div', { class: 'section-header' },
      el('h2', { class: 'section-title' }, '庫存提醒'),
    );

    if (lowStockProducts.length === 0) {
      lowStockWrap.replaceChildren(
        header,
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-state-title' }, '庫存狀態正常'),
          el('div', { class: 'empty-state-desc' }, '目前沒有低於安全庫存的商品。'),
        ),
      );
      return;
    }

    lowStockWrap.replaceChildren(
      el('div', { class: 'section-header' },
        el('h2', { class: 'section-title' }, '庫存提醒'),
        el('span', { class: 'badge badge-danger' }, `${lowStockTotal} 項低於安全庫存${lowStockTotal > lowStockProducts.length ? `（顯示前 ${lowStockProducts.length} 項，至商品頁查看全部）` : ''}`),
      ),
      el('div', { class: 'table-wrap' },
        el('table', {},
          el('thead', {},
            el('tr', {},
              el('th', {}, '品名'),
              el('th', {}, '規格'),
              el('th', {}, '材質'),
              el('th', { class: 'numeric' }, '目前庫存'),
              el('th', { class: 'numeric' }, '安全庫存'),
            )
          ),
          el('tbody', {},
            ...lowStockProducts.map((p) => el('tr', {
              class: 'row-low',
              style: { cursor: 'pointer' },
              onclick: () => { location.hash = `#/products/${p.id}`; },
            },
              el('td', { style: { fontWeight: '600' } }, p.name),
              el('td', {}, p.spec ?? ''),
              el('td', {}, p.material ?? ''),
              el('td', { class: 'numeric', style: { color: 'var(--danger)', fontWeight: '700' } }, String(p.stock_qty ?? 0)),
              el('td', { class: 'numeric' }, String(p.safety_stock ?? 0)),
            ))
          )
        )
      )
    );
  }

  // M3：信用額度總覽（超額／逾期客戶；reader 額度欄位由後端遮蔽）。
  function renderCredit() {
    const credit = dashboard?.credit;
    if (!credit || (!credit.customers?.length && !credit.overdue_total_twd && !credit.overdue_notes_total_twd)) {
      creditWrap.replaceChildren();
      return;
    }
    const fmt = (v) => (v == null ? '—' : twdMoney(v));
    creditWrap.replaceChildren(
      el('div', { class: 'section-header' },
        el('h2', { class: 'section-title' }, '信用額度與逾期未收')),
      el('p', { style: { fontSize: '14px' } },
        `逾期未收合計 ${fmt(credit.overdue_total_twd)}；逾期未兌現支票 ${fmt(credit.overdue_notes_total_twd ?? 0)}`
        + `；應收票據（未兌現）合計 ${fmt(credit.notes_receivable_total_twd ?? 0)}；超額客戶 ${credit.over_limit_count} 家`),
      credit.customers.length
        ? el('div', { class: 'table-wrap' }, el('table', {},
          el('thead', {}, el('tr', {},
            el('th', {}, '客戶'), el('th', { class: 'numeric' }, '應收帳款'),
            el('th', { class: 'numeric' }, '應收票據（未兌現）'), el('th', { class: 'numeric' }, '總曝險'),
            el('th', { class: 'numeric' }, '信用額度'), el('th', { class: 'numeric' }, '使用率'),
            el('th', { class: 'numeric' }, '超額'), el('th', { class: 'numeric' }, '逾期未收'),
            el('th', { class: 'numeric' }, '逾期未兌現'))),
          el('tbody', {}, ...credit.customers.map((c) => el('tr', {},
            el('td', {}, c.customer_name),
            el('td', { class: 'numeric' }, fmt(c.unpaid_twd)),
            el('td', { class: 'numeric' }, fmt(c.notes_receivable_twd ?? 0)),
            el('td', { class: 'numeric', style: { fontWeight: '600' } }, fmt(c.exposure_twd ?? c.unpaid_twd)),
            el('td', { class: 'numeric' }, c.credit_limit_twd == null ? '不設限' : fmt(c.credit_limit_twd)),
            el('td', { class: 'numeric' }, c.usage_ratio == null ? '—' : `${Math.round(c.usage_ratio * 100)}%`),
            el('td', { class: 'numeric', style: c.over_twd > 0 ? { color: 'var(--danger)', fontWeight: '600' } : {} },
              c.over_twd > 0 ? fmt(c.over_twd) : '—'),
            el('td', { class: 'numeric', style: c.overdue_twd > 0 ? { color: 'var(--danger)', fontWeight: '600' } : {} },
              c.overdue_twd > 0 ? fmt(c.overdue_twd) : '—'),
            el('td', { class: 'numeric', style: c.overdue_notes_twd > 0 ? { color: 'var(--danger)', fontWeight: '600' } : {} },
              c.overdue_notes_twd > 0 ? fmt(c.overdue_notes_twd) : '—'))))))
        : el('div', { style: { color: 'var(--muted)', fontSize: '13px' } }, '無超額或逾期客戶'),
    );
  }

  let agingBasis = 'due';
  async function renderAging() {
    try {
      const [cust, supp] = await Promise.all([
        api.get(`/api/aging?type=customer&basis=${agingBasis}`),
        api.get(`/api/aging?type=supplier&basis=${agingBasis}`),
      ]);
      const fmt = (v) => (v == null ? '—' : twdMoney(v));
      const buckets = agingBasis === 'due'
        ? [['not_due', '未到期'], ['overdue_1_30', '逾期 1–30 天'],
          ['overdue_31_60', '逾期 31–60 天'], ['overdue_61_90', '逾期 61–90 天'],
          ['overdue_90_plus', '逾期 90 天以上']]
        : [['d0_30', '0–30 天'], ['d31_60', '31–60 天'],
          ['d61_90', '61–90 天'], ['d91_plus', '91 天以上']];
      const table = (title, data, notesLabel) => el('div', {},
        el('h3', { style: { fontSize: '14px', margin: '12px 0 8px' } }, title),
        data.parties.length
          ? el('div', { class: 'table-wrap' }, el('table', {},
            el('thead', {}, el('tr', {}, el('th', {}, '往來對象'),
              ...buckets.map(([, label]) => el('th', { class: 'numeric' }, label)),
              el('th', { class: 'numeric' }, '帳款合計'),
              el('th', { class: 'numeric' }, notesLabel),
              el('th', { class: 'numeric' }, '逾期未兌現'),
              el('th', { class: 'numeric' }, '總曝險'))),
            el('tbody', {}, ...data.parties.map((r) => el('tr', {},
              el('td', {}, r.party_name),
              ...buckets.map(([key]) => el('td', { class: 'numeric' }, fmt(r[key]))),
              el('td', { class: 'numeric' }, fmt(r.total)),
              el('td', { class: 'numeric' }, fmt(r.notes_twd ?? 0)),
              el('td', { class: 'numeric', style: r.notes_overdue_twd > 0 ? { color: 'var(--danger)', fontWeight: '600' } : {} },
                r.notes_overdue_twd > 0 ? fmt(r.notes_overdue_twd) : '—'),
              el('td', { class: 'numeric', style: { fontWeight: '600' } }, fmt(r.exposure_twd ?? r.total))))),
            el('tfoot', {}, el('tr', { class: 'total-row' },
              el('td', {}, '合計'),
              ...buckets.map(([key]) => el('td', { class: 'numeric' }, fmt(data.totals[key]))),
              el('td', { class: 'numeric' }, fmt(data.totals.total)),
              el('td', { class: 'numeric' }, fmt(data.totals.notes_twd ?? 0)),
              el('td', { class: 'numeric' }, fmt(data.totals.notes_overdue_twd ?? 0)),
              el('td', { class: 'numeric' }, fmt(data.totals.exposure_twd ?? data.totals.total))))))
          : el('div', { style: { color: 'var(--muted)', fontSize: '13px' } }, '無未付餘額'));
      const pendingLine = (title, data) => {
        const rows = data.pending_returns ?? [];
        if (!rows.length) return null;
        return el('div', { style: { fontSize: '13px', color: 'var(--danger)', marginTop: '6px' } },
          `${title}待處理退貨：${rows.map((row) => `${row.party_name} ${fmt(row.amount)}`).join('；')}`);
      };
      const basisSelect = el('select', { 'aria-label': '帳齡基準' },
        el('option', { value: 'due' }, '依到期日'),
        el('option', { value: 'doc' }, '依單據日'));
      basisSelect.value = agingBasis;
      basisSelect.addEventListener('change', () => {
        agingBasis = basisSelect.value;
        renderAging();
      });
      const estimated = (cust.estimated_due_count ?? 0) + (supp.estimated_due_count ?? 0);
      agingWrap.replaceChildren(...[
        el('div', { class: 'section-header' },
          el('h2', { class: 'section-title' },
            `帳齡（未付餘額，${agingBasis === 'due' ? '依到期日' : '依單據日'}）`),
          basisSelect),
        estimated > 0
          ? el('div', { style: { fontSize: '12px', color: 'var(--muted)' } },
            `含 ${estimated} 張遷移推算到期日單據（due_date_estimated），可逐單修改到期日。`)
          : null,
        table('應收帳款／應收票據（客戶）', cust, '應收票據（未兌現）'),
        pendingLine('應收', cust),
        table('應付帳款／應付票據（供應商）', supp, '應付票據（未兌現）'),
        pendingLine('應付', supp),
      ].filter(Boolean));
    } catch { agingWrap.replaceChildren(); }
  }

  monthInput.addEventListener('change', load);
  prevBtn.addEventListener('click', () => { monthInput.value = shiftMonth(monthInput.value, -1); load(); });
  nextBtn.addEventListener('click', () => { monthInput.value = shiftMonth(monthInput.value, 1); load(); });
  thisBtn.addEventListener('click', () => { monthInput.value = ymOfDate(_nowPeriod.end); load(); });

  await load();
}

export async function render(element, params) {
  return renderDashboard(element, params);
}

// Sprint 9 結帳報表：F2 收付款彙總、F3 存貨評價＋進銷存彙總。
import { api } from '../lib/api.mjs';
import { el, alertDialog, twdMoney, unitCost } from '../lib/dom.mjs';
import { periodFor } from '../../shared/domain.mjs';

function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const fmt = (cents) => (cents == null ? '—' : twdMoney(cents));
const qtyFmt = (qty) => Number(qty ?? 0).toLocaleString('zh-TW', { maximumFractionDigits: 3 });

function table(headers, rows) {
  return el('div', { class: 'table-wrap' },
    el('table', { class: 'table' },
      el('thead', {}, el('tr', {}, ...headers.map((h) => el('th', {}, h)))),
      el('tbody', {}, ...rows),
    ));
}

function downloadCsv(path, filename) {
  return async () => {
    const res = await fetch(path);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || '匯出失敗');
    }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  };
}

export async function render(element) {
  const period = periodFor(todayYmd());
  const fromInput = el('input', { type: 'date', value: period.start, 'aria-label': '期間起日' });
  const toInput = el('input', { type: 'date', value: period.end, 'aria-label': '期間迄日' });
  const body = el('div', {}, el('div', { class: 'empty-state' },
    el('div', { class: 'empty-state-desc' }, '載入中…')));

  const query = () => `from=${encodeURIComponent(fromInput.value)}&to=${encodeURIComponent(toInput.value)}`;

  async function load() {
    body.replaceChildren(el('div', { class: 'empty-state' },
      el('div', { class: 'empty-state-desc' }, '載入中…')));
    try {
      const [payments, valuation, flow] = await Promise.all([
        api.get(`/api/reports/payments-summary?${query()}&uncleared_checks=true`),
        api.get('/api/reports/inventory-valuation'),
        api.get(`/api/reports/inventory-flow?${query()}`),
      ]);
      body.replaceChildren(
        paymentsSection(payments),
        valuationSection(valuation),
        flowSection(flow),
      );
    } catch (err) {
      body.replaceChildren(el('div', { class: 'empty-state' },
        el('div', { class: 'empty-state-title' }, '載入失敗'),
        el('div', { class: 'empty-state-desc' }, err.message || '載入報表失敗')));
    }
  }

  function section(title, csvPath, csvName, ...children) {
    return el('section', { class: 'section' },
      el('div', { class: 'section-header' },
        el('h2', { class: 'section-title' }, title),
        el('button', {
          class: 'btn btn-ghost btn-sm', type: 'button',
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            try { await downloadCsv(csvPath(), csvName)(); }
            catch (err) { await alertDialog({ title: '匯出失敗', message: err.message, tone: 'error' }); }
            e.currentTarget.disabled = false;
          },
        }, '匯出 CSV'),
      ),
      ...children,
    );
  }

  function paymentsSection(data) {
    const groupTable = (title, rows, nameKey) => el('div', {},
      el('h3', { style: { fontSize: '14px', margin: '12px 0 6px' } }, title),
      rows.length
        ? table(['對象/方式', '筆數', '金額'], rows.map((r) => el('tr', {},
          el('td', {}, r[nameKey] ?? '—'),
          el('td', { class: 'numeric' }, String(r.count)),
          el('td', { class: 'numeric' }, fmt(r.amount_twd)))))
        : el('p', { style: { color: 'var(--muted)', fontSize: '13px' } }, '期間內無紀錄'));
    return section(
      `收付款彙總（${data.period.from} ～ ${data.period.to}）`,
      () => `/api/reports/payments-summary?format=csv&${query()}`,
      '進銷存-收付款彙總.csv',
      el('p', { style: { fontSize: '14px', display: 'flex', gap: '24px', flexWrap: 'wrap' } },
        el('span', {}, `收款合計 ${fmt(data.receipts.total_twd)}（${data.receipts.count} 筆）`),
        el('span', {}, `付款合計 ${fmt(data.payments_out.total_twd)}（${data.payments_out.count} 筆）`)),
      groupTable('收款（依客戶）', data.receipts.by_party, 'party_name'),
      groupTable('收款（依方式）', data.receipts.by_method, 'method_label'),
      groupTable('付款（依供應商）', data.payments_out.by_party, 'party_name'),
      groupTable('付款（依方式）', data.payments_out.by_method, 'method_label'),
      ...(data.uncleared_checks ? [
        el('h3', { style: { fontSize: '14px', margin: '12px 0 6px' } },
          `未兌現支票（票到期日 ≥ ${data.uncleared_checks.today}，共 ${data.uncleared_checks.count} 張；`
          + `應收票據 ${fmt(data.uncleared_checks.receipts_twd)}、應付票據 ${fmt(data.uncleared_checks.payments_twd)}）`),
        data.uncleared_checks.entries.length
          ? table(['收/付', '對象', '單號', '票號', '支票到期日', '金額'],
            data.uncleared_checks.entries.map((r) => el('tr', {},
              el('td', {}, r.kind === 'receipt' ? '收款' : '付款'),
              el('td', {}, r.party_name ?? '—'),
              el('td', { class: 'mono' }, r.doc_no ?? '—'),
              el('td', { class: 'mono' }, r.check_no ?? '—'),
              el('td', {}, r.check_due_date ?? '—'),
              el('td', { class: 'numeric' }, fmt(r.amount_twd)))))
          : el('p', { style: { color: 'var(--muted)', fontSize: '13px' } }, '無未兌現支票'),
      ] : []),
      el('h3', { style: { fontSize: '14px', margin: '12px 0 6px' } }, '逐筆明細'),
      data.entries.length
        ? table(['日期', '收/付', '對象', '單號', '方式', '票號／到期日', '金額', '備註'],
          data.entries.map((r) => el('tr', {},
            el('td', {}, r.paid_date),
            el('td', {}, r.kind === 'receipt' ? '收款' : '付款'),
            el('td', {}, r.party_name ?? '—'),
            el('td', { class: 'mono' }, r.doc_no ?? '—'),
            el('td', {}, r.method_label),
            el('td', {}, r.method === 'check'
              ? `${r.check_no ?? '—'}／${r.check_due_date ?? '—'}${r.check_cleared ? '（已兌現）' : ''}` : '—'),
            el('td', { class: 'numeric' }, fmt(r.amount_twd)),
            el('td', {}, r.note ?? '—'))))
        : el('p', { style: { color: 'var(--muted)', fontSize: '13px' } }, '期間內無收付款'),
    );
  }

  function valuationSection(data) {
    return section(
      `存貨評價表（評價日 ${data.as_of}）`,
      () => '/api/reports/inventory-valuation?format=csv',
      '進銷存-存貨評價.csv',
      el('p', { style: { fontSize: '14px' } },
        `期末存貨合計 ${fmt(data.total_value_twd)}（零件庫存 × 平均成本；set 組成本僅供參考，不重複計入）`),
      table(['SKU', '品名', '規格', '庫存量', '平均成本', '存貨金額'],
        data.parts.map((r) => el('tr', {},
          el('td', { class: 'mono' }, r.sku ?? '—'),
          el('td', {}, r.name),
          el('td', {}, r.spec ?? '—'),
          el('td', { class: 'numeric' }, qtyFmt(r.stock_qty)),
          el('td', { class: 'numeric' }, unitCost(r.avg_cost_milli)),
          el('td', { class: 'numeric' }, fmt(r.value_twd))))),
      el('h3', { style: { fontSize: '14px', margin: '12px 0 6px' } }, 'set 套件（參考）'),
      data.sets.length
        ? table(['SKU', '品名', '規格', '可組數', '組成本（參考）'],
          data.sets.map((r) => el('tr', {},
            el('td', { class: 'mono' }, r.sku ?? '—'),
            el('td', {}, r.name),
            el('td', {}, r.spec ?? '—'),
            el('td', { class: 'numeric' }, qtyFmt(r.buildable_qty)),
            el('td', { class: 'numeric' }, unitCost(r.set_cost_milli)))))
        : el('p', { style: { color: 'var(--muted)', fontSize: '13px' } }, '無 set 套件'),
    );
  }

  function flowSection(data) {
    const row = (label, s) => el('tr', {},
      el('td', {}, label),
      el('td', { class: 'numeric' }, String(s.count)),
      el('td', { class: 'numeric' }, qtyFmt(s.qty_pcs)),
      el('td', { class: 'numeric' }, qtyFmt(s.qty_set)),
      el('td', { class: 'numeric' }, fmt(s.net_twd)),
      el('td', { class: 'numeric' }, fmt(s.tax_twd)),
      el('td', { class: 'numeric' }, fmt(s.gross_twd)));
    return section(
      `進銷存彙總（${data.period.from} ～ ${data.period.to}，未稅）`,
      () => `/api/reports/inventory-flow?format=csv&${query()}`,
      '進銷存-進銷存彙總.csv',
      table(['類別', '單據數', '數量（pcs）', '數量（set 組）', '未稅金額', '稅額', '含稅金額'], [
        row('進貨', data.purchases),
        row('銷貨', data.sales),
        row('銷貨退貨', data.sales_returns),
        row('進貨退貨', data.purchase_returns),
        el('tr', {},
          el('td', {}, '庫存調整'),
          el('td', { class: 'numeric' }, String(data.adjustments.count)),
          el('td', { class: 'numeric' }, qtyFmt(data.adjustments.qty_delta)),
          el('td', { class: 'numeric' }, '—'),
          el('td', { class: 'numeric' }, fmt(data.adjustments.amount_in_twd)),
          el('td', { class: 'numeric' }, '—'),
          el('td', { class: 'numeric' }, '—')),
      ]),
      el('p', { style: { color: 'var(--muted)', fontSize: '12px' } },
        '調整未稅金額僅含入庫調整（數量 × 單位成本）；出庫調整成本未存快照，不列金額。'),
      el('h3', { style: { fontSize: '14px', margin: '12px 0 6px' } }, '逐商品'),
      el('p', { style: { color: 'var(--muted)', fontSize: '12px' } },
        '零件銷貨量含 set 組成扣料、銷退量含 set 回補，可與庫存勾稽；零件金額僅直接交易，不分攤 set 售價。'),
      data.by_product.length
        ? table(['SKU', '品名', '進貨量', '進貨未稅', '銷貨量', '銷貨未稅', '銷退量', '銷退未稅', '進退量', '進退未稅', '調整量'],
          data.by_product.map((r) => el('tr', {},
            el('td', { class: 'mono' }, r.sku ?? '—'),
            el('td', {}, r.name),
            el('td', { class: 'numeric' }, qtyFmt(r.purchase_qty)),
            el('td', { class: 'numeric' }, fmt(r.purchase_amount_twd)),
            el('td', { class: 'numeric' }, qtyFmt(r.sales_qty)),
            el('td', { class: 'numeric' }, fmt(r.sales_amount_twd)),
            el('td', { class: 'numeric' }, qtyFmt(r.sales_return_qty)),
            el('td', { class: 'numeric' }, fmt(r.sales_return_amount_twd)),
            el('td', { class: 'numeric' }, qtyFmt(r.purchase_return_qty)),
            el('td', { class: 'numeric' }, fmt(r.purchase_return_amount_twd)),
            el('td', { class: 'numeric' }, qtyFmt(r.adjustment_qty_delta)))))
        : el('p', { style: { color: 'var(--muted)', fontSize: '13px' } }, '期間內無進銷存交易'),
    );
  }

  element.replaceChildren(
    el('div', { class: 'toolbar', style: { marginBottom: '16px' } },
      el('div', { class: 'toolbar-group' },
        el('label', { class: 'toolbar-label' }, '期間'),
        fromInput,
        el('span', {}, '～'),
        toInput,
        el('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: load }, '查詢'),
        el('button', {
          class: 'btn btn-ghost btn-sm', type: 'button',
          onclick: () => {
            const p = periodFor(todayYmd());
            fromInput.value = p.start;
            toInput.value = p.end;
            load();
          },
        }, '本月結期'),
      ),
    ),
    body,
  );
  await load();
}

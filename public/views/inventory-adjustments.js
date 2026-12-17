import { api } from '../lib/api.mjs';
import { el, unitCost, confirmDialog, alertDialog } from '../lib/dom.mjs';
import { mulHalfUp } from '../../shared/domain.mjs';
import { createProductPicker } from '../lib/product-picker.mjs';
import { canWrite, isAdmin } from '../lib/role.mjs';

const LABELS = { opening: '期初入庫', count: '盤點差異', correction: '更正', damage: '損壞', loss: '遺失', other: '其他' };
const todayLocal = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

export async function render(element) {
  element.replaceChildren(el('p', { role: 'status' }, '載入庫存調整資料…'));
  try {
    const adjustments = await api.get('/api/inventory-adjustments');
    // D6：商品搜尋選取（含停用商品），不全載入。
    const picker = createProductPicker({ includeInactive: true, productType: 'part' });
    const qty = el('input', { type: 'number', step: 'any', required: true, 'aria-label': '數量變化' });
    const cost = el('input', { type: 'number', min: '0', step: '0.0001', placeholder: '例：0.3000', 'aria-label': '增加庫存單位成本（NT$/個，小數 4 位）' });
    const date = el('input', { type: 'text', required: true, inputmode: 'numeric', pattern: '\\d{4}-\\d{2}-\\d{2}', placeholder: 'YYYY-MM-DD', value: todayLocal(), 'aria-label': '調整日期（YYYY-MM-DD）' });
    const reason = el('select', { 'aria-label': '調整原因' }, ...Object.entries(LABELS).map(([key, text]) => el('option', { value: key }, text)));
    const note = el('input', { type: 'text', maxlength: '500', placeholder: '盤點單號或原因說明', 'aria-label': '備註' });
    const error = el('p', { class: 'field-error', role: 'alert', hidden: true });
    const list = el('div', { class: 'table-wrap' }, el('table', {},
      el('thead', {}, el('tr', {}, ...['日期', '單號', '商品', '原因', '數量變化', '單位成本', '備註', '操作'].map((x) => el('th', {}, x)))),
      el('tbody', {}, ...adjustments.map((a) => el('tr', {},
        el('td', {}, a.date), el('td', { class: 'mono' }, a.doc_no), el('td', {}, `${a.product_name}${a.product_spec ? `｜${a.product_spec}` : ''}`),
        el('td', {}, LABELS[a.reason] || a.reason), el('td', { class: 'numeric' }, `${a.qty_delta > 0 ? '+' : ''}${a.qty_delta}`),
        el('td', { class: 'numeric' }, a.unit_cost_milli == null ? '沿用當時平均成本' : unitCost(a.unit_cost_milli)), el('td', {}, a.note || '—'),
        el('td', {}, el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          ...(isAdmin() ? [el('button', { class: 'btn btn-ghost btn-sm', onclick: () => openEditor(a, element) }, '編輯')] : []), // 編輯/刪除調整限管理者
          ...(isAdmin() ? [el('button', { class: 'btn btn-danger btn-sm', onclick: async () => {
            const ok = await confirmDialog({
              title: '刪除庫存調整',
              message: `確定要刪除 ${a.doc_no} 嗎？系統會重算該商品後續庫存與成本。`,
              confirmText: '確認刪除',
              danger: true,
            });
            if (!ok) return;
            try { await api.del(`/api/inventory-adjustments/${a.id}`); render(element); }
            catch (err) { await alertDialog({ title: '刪除失敗', message: err.message || '刪除失敗', tone: 'error' }); }
          } }, '刪除')] : []),
        )),
      ))),
    ));
    // 冪等鍵：頁面開啟時產生，失敗重試沿用；成功後 render 產生新鍵。
    const idempotencyKey = crypto.randomUUID();
    const save = el('button', { class: 'btn btn-primary', onclick: async () => {
      error.hidden = true;
      const delta = Number(qty.value);
      const payload = { product_id: Number(picker.getProduct()?.id ?? 0), date: date.value, qty_delta: delta, reason: reason.value, note: note.value };
      if (delta > 0) payload.unit_cost_milli = mulHalfUp(Number(cost.value), 100000); // NT$ → 毫分
      try { save.disabled = true; await api.post('/api/inventory-adjustments', payload, { 'Idempotency-Key': idempotencyKey }); render(element); }
      catch (err) { save.disabled = false; error.textContent = err.message || '新增調整失敗'; error.hidden = false; }
    } }, '新增庫存調整');
    const form = el('section', { class: 'form-section' },
      el('h2', { class: 'form-section-title' }, '期初庫存與盤點調整'),
      el('p', { class: 'text-muted' }, '此頁用於首次建檔輸入現有庫存，或在實際盤點後修正帳面數量。正數增加庫存並輸入單位成本；負數扣減庫存並沿用調整日的移動平均成本。所有調整會列入商品庫存歷史。'),
      el('p', { class: 'text-muted' }, '已開立對帳單的期間不可再新增、修改或刪除調整（回 409 PERIOD_LOCKED，含期間與帳單單號）。如需更正已鎖定期間的調整，請在目前未鎖定的期間新增一筆原因為「更正」的調整，並於備註註明原調整單號；沒有強制解鎖。'),
      el('div', { class: 'form-grid' }, field('商品', picker.container), field('日期', date), field('數量變化', qty), field('增加庫存單位成本（NT$/個）', cost), field('原因', reason), field('備註', note)),
      error, save,
    );
    element.replaceChildren(...(canWrite() ? [form] : []), el('section', { class: 'section' }, el('h2', { class: 'section-title' }, '調整紀錄'), adjustments.length ? list : el('div', { class: 'empty-state' }, '尚無庫存調整紀錄。')));
  } catch (err) {
    element.replaceChildren(el('div', { class: 'empty-state' }, el('h2', {}, '載入失敗'), el('p', {}, err.message)));
  }
}

function openEditor(row, element) {
  const product = el('input', { value: row.product_name, disabled: true, 'aria-label': '商品' });
  const date = el('input', { type: 'text', inputmode: 'numeric', pattern: '\\d{4}-\\d{2}-\\d{2}', value: row.date, 'aria-label': '調整日期（YYYY-MM-DD）' });
  const qty = el('input', { type: 'number', step: 'any', value: row.qty_delta, 'aria-label': '數量變化' });
  const cost = el('input', { type: 'number', min: '0', step: '0.0001', value: row.unit_cost_milli == null ? '' : row.unit_cost_milli / 100000, 'aria-label': '增加庫存單位成本（NT$/個，小數 4 位）' });
  const reason = el('select', { 'aria-label': '調整原因' }, ...Object.entries(LABELS).map(([key, text]) => el('option', { value: key, selected: key === row.reason }, text)));
  const note = el('input', { value: row.note ?? '', 'aria-label': '備註' });
  const error = el('p', { role: 'alert', class: 'field-error', hidden: true });
  const modal = el('div', { class: 'modal-overlay', role: 'presentation', onclick: (event) => { if (event.target === modal) modal.remove(); } },
    el('section', { class: 'modal modal-wide', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'adjust-edit-title' },
      el('div', { class: 'modal-header' },
        el('h2', { id: 'adjust-edit-title', class: 'modal-title' }, `編輯庫存調整 ${row.doc_no}`),
      ),
      el('div', { class: 'modal-body' },
        el('div', { class: 'form-grid' }, field('商品', product), field('日期', date), field('數量變化', qty), field('增加庫存單位成本（NT$/個）', cost), field('原因', reason), field('備註', note)),
        error,
      ),
      el('div', { class: 'modal-footer' }, el('button', { class: 'btn btn-ghost', onclick: () => modal.remove() }, '取消'), el('button', { class: 'btn btn-primary', onclick: async () => {
        const delta = Number(qty.value);
        const payload = { date: date.value, qty_delta: delta, reason: reason.value, note: note.value };
        if (delta > 0) payload.unit_cost_milli = mulHalfUp(Number(cost.value), 100000); // NT$ → 毫分
        try { await api.put(`/api/inventory-adjustments/${row.id}`, payload); modal.remove(); render(element); }
        catch (err) { error.textContent = err.message; error.hidden = false; }
      } }, '儲存')),
    ),
  );
  document.body.appendChild(modal);
  date.focus();
}

function field(labelText, input) {
  const id = `field-${Math.random().toString(36).slice(2)}`;
  input.id = id;
  const label = el('label', { for: id }, labelText);
  return el('div', { class: 'form-field' }, label, input);
}

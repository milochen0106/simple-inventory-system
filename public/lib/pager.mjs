// D6：列表分頁控制（總筆數、上一頁／下一頁、跳頁）。
import { el } from './dom.mjs';

export function createPager(onPageChange) {
  const info = el('span', { style: { fontSize: '13px', color: 'var(--muted)' } }, '');
  const prevBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '上一頁');
  const nextBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '下一頁');
  const jumpInput = el('input', {
    type: 'number', min: '1', step: '1', 'aria-label': '跳至頁碼',
    style: { width: '70px' },
  });
  const jumpBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '跳頁');
  let meta = { total: 0, page: 1, page_size: 50, total_pages: 0 };

  prevBtn.addEventListener('click', () => { if (meta.page > 1) onPageChange(meta.page - 1); });
  nextBtn.addEventListener('click', () => {
    if (meta.page < meta.total_pages) onPageChange(meta.page + 1);
  });
  const jump = () => {
    const target = Number(jumpInput.value);
    if (Number.isInteger(target) && target >= 1 && target <= Math.max(1, meta.total_pages)) {
      onPageChange(target);
    }
  };
  jumpBtn.addEventListener('click', jump);
  jumpInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); jump(); } });

  const element = el('div', {
    class: 'pager',
    style: {
      display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
      padding: '10px 2px',
    },
  }, info, prevBtn, nextBtn, jumpInput, jumpBtn);

  function update(nextMeta) {
    if (nextMeta) meta = nextMeta;
    info.textContent = meta.total === 0
      ? '共 0 筆'
      : `共 ${meta.total} 筆，第 ${meta.page} / ${meta.total_pages} 頁（每頁 ${meta.page_size} 筆）`;
    prevBtn.disabled = meta.page <= 1;
    nextBtn.disabled = meta.page >= meta.total_pages;
    jumpInput.max = String(Math.max(1, meta.total_pages));
  }
  update(meta);
  return { element, update };
}

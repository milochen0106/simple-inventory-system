// DOM 共用工具。模組頂層不引用 document（僅在函式內使用），
// 以便 Node 測試可匯入純函式部分。

import { fmtMoney, fmtTwdMoney, fmtUnitCost } from '../../shared/domain.mjs';

/** 建立元素：el('div', { class: 'box' }, el('span', 'text'))。 */
export function el(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') {
      element.className = value;
    } else if (key === 'style' && typeof value === 'object') {
      Object.assign(element.style, value);
    } else if (key.startsWith('on') && typeof value === 'function') {
      element.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value == null || value === false) {
      // skip
    } else {
      element.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    if (child == null) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      element.appendChild(document.createTextNode(String(child)));
    } else if (Array.isArray(child)) {
      for (const c of child) {
        if (c != null) element.appendChild(c);
      }
    } else {
      element.appendChild(child);
    }
  }
  return element;
}

/** 解析 location.hash：#/products/12 → { view: 'products', id: '12' }。空白 → dashboard。 */
export function parseHash(hash) {
  const h = (hash || '').replace(/^#/, '');
  if (!h || h === '/') return { view: 'dashboard', id: null };
  const parts = h.split('/').filter((p) => p !== '');
  const view = parts[0] || 'dashboard';
  const id = parts.length > 1 ? parts[1] : null;
  return { view, id };
}

/** 金額格式化：分 → '1,200.00'。 */
export function money(cents) {
  return fmtMoney(cents);
}

/** 新臺幣金額格式化：分 → 'NT$1,200.00'（固定兩位小數）。 */
export function twdMoney(cents) {
  return `NT$${fmtTwdMoney(cents)}`;
}

/**
 * 成本金額格式化：值為 null（唯讀角色遮蔽）時顯示「—」，否則格式化為台幣。
 * 供唯讀角色的成本欄位顯示使用，避免把遮蔽值誤顯示為 NT$0。
 */
export function costTwd(cents) {
  return cents == null ? '—' : twdMoney(cents);
}

/**
 * 單位成本格式化（M4）：毫分 → 'NT$50.6250'（小數 4 位）；
 * null（唯讀角色遮蔽）顯示「—」。
 */
export function unitCost(milli) {
  return milli == null ? '—' : `NT$${fmtUnitCost(milli)}`;
}


/** 將元素的內容清空後掛入新內容。 */
export function mount(element, ...children) {
  element.replaceChildren(...children);
}

/** 可搜尋的下拉選單：container 內含搜尋輸入框、主題一致的自訂下拉清單與同步的隱藏 select。 */
export function createSearchableSelect(placeholder, ...options) {
  const container = el('div', { class: 'searchable-select' });
  const searchInput = el('input', {
    type: 'search',
    class: 'searchable-select-input',
    placeholder: placeholder || '搜尋並選擇…',
    autocomplete: 'off',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
  });
  const select = el('select', { class: 'searchable-select-native', tabindex: '-1', 'aria-hidden': 'true', style: { display: 'none' } }, ...options);
  const menu = el('div', { class: 'searchable-select-menu', role: 'listbox', hidden: true });
  container.appendChild(searchInput);
  container.appendChild(menu);
  container.appendChild(select);

  let isOpen = false;
  let activeIndex = -1;
  let visibleOptions = [];
  let isTyping = false;

  function selectedText() {
    return select.options[select.selectedIndex]?.textContent || '';
  }

  function renderMenu(filterText) {
    const allOptions = Array.from(select.options);
    const q = String(filterText ?? '').toLowerCase().trim();
    visibleOptions = q === ''
      ? allOptions
      : allOptions.filter((opt) => opt.textContent.toLowerCase().includes(q));

    if (visibleOptions.length === 0) {
      activeIndex = -1;
      menu.replaceChildren(
        el('div', { class: 'searchable-select-empty' }, '沒有符合的項目')
      );
      return;
    }

    const currentValue = select.value;
    if (activeIndex < 0 || activeIndex >= visibleOptions.length) {
      const selIdx = visibleOptions.findIndex((o) => o.value === currentValue);
      activeIndex = selIdx >= 0 ? selIdx : 0;
    }

    const buttons = visibleOptions.map((opt, idx) => {
      const isSelected = opt.value === currentValue;
      const isActive = idx === activeIndex;
      return el('button', {
        type: 'button',
        class: `searchable-select-option${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`,
        role: 'option',
        'aria-selected': isSelected ? 'true' : 'false',
        onmousedown: (e) => {
          // 阻止 blur 先於選取觸發
          e.preventDefault();
        },
        onclick: () => {
          chooseOption(opt);
        },
      }, opt.textContent);
    });
    menu.replaceChildren(...buttons);
  }

  function openMenu(showAll = false) {
    isOpen = true;
    menu.hidden = false;
    searchInput.setAttribute('aria-expanded', 'true');
    const query = showAll ? '' : searchInput.value;
    activeIndex = -1;
    renderMenu(query);
    if (typeof searchInput.getBoundingClientRect === 'function' && typeof window !== 'undefined') {
      const rect = searchInput.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const spaceAbove = rect.top;
      menu.classList.toggle('is-upward', spaceBelow < 220 && spaceAbove > spaceBelow);
    }
  }

  function closeMenu({ restoreText = true } = {}) {
    if (!isOpen && menu.hidden) return;
    isOpen = false;
    isTyping = false;
    menu.hidden = true;
    menu.classList.remove('is-upward');
    searchInput.setAttribute('aria-expanded', 'false');
    if (restoreText) {
      searchInput.value = selectedText();
    }
  }

  function chooseOption(opt) {
    if (!opt) return;
    const changed = select.value !== opt.value;
    select.value = opt.value;
    searchInput.value = opt.textContent || '';
    closeMenu({ restoreText: false });
    if (changed) {
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  const onDocPointerDown = (e) => {
    if (!isOpen) return;
    if (!container.isConnected) {
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      return;
    }
    if (!container.contains(e.target)) {
      closeMenu({ restoreText: true });
    }
  };
  document.addEventListener('pointerdown', onDocPointerDown, true);

  searchInput.addEventListener('focus', () => {
    isTyping = false;
    openMenu(true);
  });

  searchInput.addEventListener('click', () => {
    if (!isOpen) {
      isTyping = false;
      openMenu(true);
    }
  });

  searchInput.addEventListener('input', () => {
    isTyping = true;
    activeIndex = -1;
    if (!isOpen) {
      isOpen = true;
      menu.hidden = false;
      searchInput.setAttribute('aria-expanded', 'true');
    }
    renderMenu(searchInput.value);
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) openMenu(!isTyping);
      if (visibleOptions.length > 0) {
        activeIndex = (activeIndex + 1) % visibleOptions.length;
        renderMenu(isTyping ? searchInput.value : '');
        menu.children[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) openMenu(!isTyping);
      if (visibleOptions.length > 0) {
        activeIndex = activeIndex <= 0 ? visibleOptions.length - 1 : activeIndex - 1;
        renderMenu(isTyping ? searchInput.value : '');
        menu.children[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
      }
    } else if (e.key === 'Enter') {
      if (isOpen && visibleOptions.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        chooseOption(visibleOptions[Math.max(0, activeIndex)]);
      }
    } else if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeMenu({ restoreText: true });
      }
    }
  });

  container.addEventListener('focusout', (e) => {
    if (e.relatedTarget && !container.contains(e.relatedTarget)) {
      closeMenu({ restoreText: true });
    }
  });

  function setValue(value) {
    select.value = value == null ? '' : String(value);
    searchInput.value = selectedText();
  }

  return { container, select, setValue };
}

/** 明細列欄位包裝：寬螢幕由表頭顯示欄名，窄螢幕自動顯示欄位小標籤。 */
export function lineItemCell(label, ...children) {
  return el('div', { class: 'line-item-cell' },
    label ? el('span', { class: 'line-item-mobile-label' }, label) : null,
    ...children,
  );
}

/** 永遠置中於畫面的確認對話方框（取代原生 window.confirm）。 */
export function confirmDialog({
  title = '確認操作',
  message = '',
  confirmText = '確認',
  cancelText = '取消',
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown, true);
      overlay.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        try { previousFocus.focus(); } catch { /* ignore */ }
      }
      resolve(result);
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    };

    const cancelBtn = el('button', {
      type: 'button',
      class: 'btn btn-ghost',
      onclick: () => finish(false),
    }, cancelText);

    const confirmBtn = el('button', {
      type: 'button',
      class: danger ? 'btn btn-danger-solid' : 'btn btn-primary',
      onclick: () => finish(true),
    }, confirmText);

    const titleId = `dlg-title-${Math.random().toString(36).slice(2)}`;
    const overlay = el('div', {
      class: 'modal-overlay',
      role: 'presentation',
      onclick: (e) => {
        if (e.target === overlay) finish(false);
      },
    },
      el('div', {
        class: 'modal modal-dialog',
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
      },
        el('div', { class: 'modal-header' },
          el('h3', { id: titleId, class: 'modal-title' }, title),
        ),
        el('div', { class: 'modal-body' },
          el('p', { class: 'modal-message' }, message),
        ),
        el('div', { class: 'modal-footer' },
          cancelBtn,
          confirmBtn,
        ),
      ),
    );

    document.addEventListener('keydown', onKeyDown, true);
    document.body.appendChild(overlay);
    (danger ? cancelBtn : confirmBtn).focus();
  });
}

/** 永遠置中於畫面的訊息對話方框（取代原生 window.alert）。 */
export function alertDialog({
  title = '系統提示',
  message = '',
  buttonText = '確定',
  tone = 'info',
} = {}) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown, true);
      overlay.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        try { previousFocus.focus(); } catch { /* ignore */ }
      }
      resolve();
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape' || e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        finish();
      }
    };

    const okBtn = el('button', {
      type: 'button',
      class: tone === 'error' ? 'btn btn-danger-solid' : 'btn btn-primary',
      onclick: finish,
    }, buttonText);

    const titleId = `dlg-title-${Math.random().toString(36).slice(2)}`;
    const overlay = el('div', {
      class: 'modal-overlay',
      role: 'presentation',
      onclick: (e) => {
        if (e.target === overlay) finish();
      },
    },
      el('div', {
        class: 'modal modal-dialog',
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
      },
        el('div', { class: 'modal-header' },
          el('h3', { id: titleId, class: 'modal-title' }, title),
        ),
        el('div', { class: 'modal-body' },
          el('p', { class: `modal-message${tone === 'error' ? ' is-error' : ''}` }, message),
        ),
        el('div', { class: 'modal-footer' },
          okBtn,
        ),
      ),
    );

    document.addEventListener('keydown', onKeyDown, true);
    document.body.appendChild(overlay);
    okBtn.focus();
  });
}

/** L5：往來對象選單標籤，同名時以統編末 4 碼分辨。 */
export function partyOptionLabel(party) {
  const taxId = String(party?.tax_id ?? '').trim();
  return taxId ? `${party.name}（統編末4碼 ${taxId.slice(-4)}）` : String(party?.name ?? '');
}

/** U6：UTC ISO 時間 → Asia/Taipei 顯示（YYYY-MM-DD HH:mm:ss）。 */
export function fmtTaipeiTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const parts = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

/**
 * L1 異常單據警示：列明異常項，備註必填才可確認。
 * 回傳備註字串；取消回 null。
 */
export function anomalyDialog(anomalies = []) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown, true);
      overlay.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        try { previousFocus.focus(); } catch { /* ignore */ }
      }
      resolve(result);
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      }
    };
    const noteInput = el('textarea', {
      rows: '3',
      placeholder: '請填寫確認原因（必填，將寫入稽核紀錄）',
      'aria-label': '異常確認備註',
      style: { width: '100%' },
    });
    const errorText = el('div', { class: 'field-error', style: { display: 'none' } }, '備註必填，請填寫後再確認。');
    const cancelBtn = el('button', {
      type: 'button', class: 'btn btn-ghost', onclick: () => finish(null),
    }, '取消，不儲存');
    const confirmBtn = el('button', {
      type: 'button',
      class: 'btn btn-primary',
      onclick: () => {
        const note = noteInput.value.trim();
        if (!note) {
          errorText.style.display = 'block';
          noteInput.focus();
          return;
        }
        finish(note);
      },
    }, '確認並儲存');
    const titleId = `dlg-title-${Math.random().toString(36).slice(2)}`;
    const overlay = el('div', {
      class: 'modal-overlay',
      role: 'presentation',
      onclick: (e) => { if (e.target === overlay) finish(null); },
    },
      el('div', {
        class: 'modal modal-dialog',
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
      },
        el('div', { class: 'modal-header' },
          el('h3', { id: titleId, class: 'modal-title' }, '單據警示確認'),
        ),
        el('div', { class: 'modal-body' },
          el('p', { class: 'modal-message' }, '偵測到以下需確認事項（異常／信用額度／逾期），確認無誤並填寫備註後才會儲存：'),
          el('ul', { style: { margin: '8px 0 12px', paddingLeft: '20px', lineHeight: '1.7' } },
            ...anomalies.map((a) => el('li', {}, `${a.label}：${a.message}`))),
          noteInput,
          errorText,
        ),
        el('div', { class: 'modal-footer' }, cancelBtn, confirmBtn),
      ),
    );
    document.addEventListener('keydown', onKeyDown, true);
    document.body.appendChild(overlay);
    noteInput.focus();
  });
}

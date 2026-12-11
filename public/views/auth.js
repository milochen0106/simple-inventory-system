// 登入、首次設定與變更密碼頁面（D1，Sprint 2）。
import { api } from '../lib/api.mjs';
import { el, mount } from '../lib/dom.mjs';

function authShell(title, subtitle, ...children) {
  return el('div', { class: 'auth-page' },
    el('div', { class: 'auth-card' },
      el('div', { class: 'auth-brand' },
        el('span', { class: 'auth-brand-icon', 'aria-hidden': 'true' }, '庫'),
        el('div', {},
          el('div', { class: 'auth-brand-name' }, '簡易進銷存'),
          el('div', { class: 'auth-brand-sub' }, 'Inventory System'),
        ),
      ),
      el('h1', { class: 'auth-title' }, title),
      el('p', { class: 'auth-subtitle' }, subtitle),
      ...children,
    ),
  );
}

function fieldRow(label, input) {
  return el('label', { class: 'auth-field' },
    el('span', { class: 'auth-field-label' }, label),
    input,
  );
}

function errorBox() {
  return el('div', { class: 'field-error', style: { display: 'none' } }, '');
}

function showError(box, message) {
  box.textContent = message;
  box.style.display = 'block';
}

/** 登入頁：帳號密碼登入；失敗不透露是帳號或密碼錯誤（後端回通用訊息）。 */
export async function renderLogin(element) {
  const usernameInput = el('input', { type: 'text', autocomplete: 'username', placeholder: '使用者名稱', autofocus: true });
  const passwordInput = el('input', { type: 'password', autocomplete: 'current-password', placeholder: '密碼' });
  const errBox = errorBox();

  const form = el('form', {
    class: 'auth-form',
    onsubmit: async (e) => {
      e.preventDefault();
      errBox.style.display = 'none';
      try {
        const { user, password_must_change } = await api.post('/api/auth/login', {
          username: usernameInput.value,
          password: passwordInput.value,
        });
        // hash 未變時 hashchange 不會觸發，需手動觸發一次重新渲染。
        const target = password_must_change ? '#/change-password' : '#/dashboard';
        if (location.hash === target) {
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        } else {
          location.hash = target;
        }
        void user;
      } catch (err) {
        showError(errBox, err.message || '登入失敗，請重試。');
      }
    },
  },
    fieldRow('使用者名稱', usernameInput),
    fieldRow('密碼', passwordInput),
    errBox,
    el('button', { class: 'btn btn-primary', type: 'submit', style: { width: '100%', marginTop: '8px' } }, '登入'),
  );

  mount(element, authShell('登入', '請以帳號密碼登入本機進銷存系統。', form));
}

/** 首次設定頁：建立第一位管理者帳號；設定完成前不可使用其他功能。 */
export async function renderSetup(element) {
  const usernameInput = el('input', { type: 'text', autocomplete: 'username', placeholder: '例如：admin', autofocus: true });
  const passwordInput = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '至少 8 字元' });
  const confirmInput = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '再輸入一次密碼' });
  const errBox = errorBox();

  const form = el('form', {
    class: 'auth-form',
    onsubmit: async (e) => {
      e.preventDefault();
      errBox.style.display = 'none';
      if (passwordInput.value !== confirmInput.value) {
        showError(errBox, '兩次輸入的密碼不一致。');
        return;
      }
      try {
        await api.post('/api/auth/setup', {
          username: usernameInput.value,
          password: passwordInput.value,
        });
        await api.post('/api/auth/login', {
          username: usernameInput.value,
          password: passwordInput.value,
        });
        if (location.hash === '#/dashboard') {
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        } else {
          location.hash = '#/dashboard';
        }
      } catch (err) {
        showError(errBox, err.message || '建立管理者失敗，請重試。');
      }
    },
  },
    fieldRow('管理者帳號', usernameInput),
    fieldRow('密碼', passwordInput),
    fieldRow('確認密碼', confirmInput),
    errBox,
    el('button', { class: 'btn btn-primary', type: 'submit', style: { width: '100%', marginTop: '8px' } }, '建立管理者並開始使用'),
  );

  mount(element, authShell(
    '首次設定',
    '尚未建立任何使用者。請先建立第一位管理者帳號；系統沒有預設帳號密碼，完成設定前無法使用其他功能。',
    form,
  ));
}

/** 變更密碼頁：自行變更密碼；臨時密碼登入時強制顯示此頁。 */
export async function renderChangePassword(element) {
  const currentInput = el('input', { type: 'password', autocomplete: 'current-password', placeholder: '目前密碼', autofocus: true });
  const newInput = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '新密碼（至少 8 字元）' });
  const confirmInput = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '再輸入一次新密碼' });
  const errBox = errorBox();
  const okBox = el('div', { style: { display: 'none', fontSize: '13px', color: 'var(--primary)' } }, '密碼已變更。');

  const form = el('form', {
    class: 'auth-form',
    onsubmit: async (e) => {
      e.preventDefault();
      errBox.style.display = 'none';
      okBox.style.display = 'none';
      if (newInput.value !== confirmInput.value) {
        showError(errBox, '兩次輸入的新密碼不一致。');
        return;
      }
      try {
        await api.post('/api/auth/change-password', {
          current_password: currentInput.value,
          new_password: newInput.value,
        });
        okBox.style.display = 'block';
        if (location.hash === '#/dashboard') {
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        } else {
          location.hash = '#/dashboard';
        }
      } catch (err) {
        showError(errBox, err.message || '變更密碼失敗，請重試。');
      }
    },
  },
    fieldRow('目前密碼', currentInput),
    fieldRow('新密碼', newInput),
    fieldRow('確認新密碼', confirmInput),
    errBox,
    okBox,
    el('button', { class: 'btn btn-primary', type: 'submit', style: { width: '100%', marginTop: '8px' } }, '變更密碼'),
  );

  mount(element, authShell('變更密碼', '變更密碼後，其他裝置上的工作階段會全部失效，只保留這次登入。', form));
}

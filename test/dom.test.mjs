import test from 'node:test';
import assert from 'node:assert/strict';

// 為了測試 el()，提供一個極簡的 document 替代品（只在測試用）
globalThis.document = {
  createElement(tag) {
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      children,
      setAttribute() {},
      addEventListener() {},
      appendChild(child) {
        children.push(child);
        return child;
      },
      replaceChildren(...newChildren) {
        children.splice(0, children.length, ...newChildren.filter((c) => c != null));
      },
      get textContent() {
        return children.map((c) => (c.textContent !== undefined ? c.textContent : String(c.text ?? ''))).join('');
      },
      style: {},
    };
    return el;
  },
  createTextNode(text) {
    return { type: 'text', text, textContent: String(text) };
  },
};

import {
  el, parseHash, money, lineItemCell, createSearchableSelect, confirmDialog, alertDialog,
} from '../public/lib/dom.mjs';

test('el builds nested elements with attributes', () => {
  const root = el('div', { class: 'box', 'data-id': '42' },
    el('span', {}, 'hello'),
    el('span', {}, 'world'),
  );

  assert.equal(root.tagName, 'DIV');
  assert.equal(root.className, 'box');
  assert.equal(root.children.length, 2);
  assert.equal(root.children[0].textContent, 'hello');
  assert.equal(root.children[1].textContent, 'world');
});

test('money formats cents through shared formatter', () => {
  assert.equal(money(567000), '5,670.00');
  assert.equal(money(5), '0.05');
  assert.equal(money(0), '0.00');
});

test('parseHash splits view and id', () => {
  assert.deepEqual(parseHash('#/products/12'), { view: 'products', id: '12' });
  assert.deepEqual(parseHash('#/sales/3'), { view: 'sales', id: '3' });
  assert.deepEqual(parseHash('#/dashboard'), { view: 'dashboard', id: null });
  assert.deepEqual(parseHash(''), { view: 'dashboard', id: null });
  assert.deepEqual(parseHash('#/'), { view: 'dashboard', id: null });
  assert.deepEqual(parseHash('#/statements'), { view: 'statements', id: null });
});

test('lineItemCell wraps label and control with mobile label class', () => {
  const cell = lineItemCell('數量', el('input', { type: 'text' }));
  assert.equal(cell.className, 'line-item-cell');
  assert.equal(cell.children.length, 2);
  assert.equal(cell.children[0].className, 'line-item-mobile-label');
  assert.equal(cell.children[0].textContent, '數量');
  assert.equal(cell.children[1].tagName, 'INPUT');
});

test('dialog and searchable select helpers are exported functions', () => {
  assert.equal(typeof createSearchableSelect, 'function');
  assert.equal(typeof confirmDialog, 'function');
  assert.equal(typeof alertDialog, 'function');
});

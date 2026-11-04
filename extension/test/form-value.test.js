// content-scripts/form-value.js 的测试：node --test 环境，mock 最小 DOM。
// 重点验证框架兼容时序——这些是 form_input 最容易出错、又无法靠端到端截图发现的部分：
//   - 文本输入走原生 setter + InputEvent（绕过 React value tracker）
//   - checkbox/radio 走 click（React 的 onChange 映射自 click，只发 change 收不到）
//   - select 按 value/text 匹配，contenteditable 走 execCommand
// 注入方式与真实页面一致：受控求值 IIFE 后从 globalThis.__formValue 取实例。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'content-scripts', 'form-value.js'),
  'utf8',
);

// ── 最小 DOM mock ─────────────────────────────────────────────────────────────

/** 记录派发的事件序列，用于断言框架时序 */
class MockElement {
  constructor(tag, { type = '', value = '', checked = false, name = '', id = '', options = [], editable = false } = {}) {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.type = type;
    this.value = value;
    this.checked = checked;
    this.name = name;
    this.id = id;
    this.options = options;
    this.isContentEditable = editable;
    this.events = [];
    this.clickCount = 0;
  }
  dispatchEvent(ev) { this.events.push(ev.type); return true; }
  focus() { this.focused = true; }
  // click() 是浏览器原生行为：切换 checked 并派发 click+change（React 依赖这条链）
  click() {
    this.clickCount++;
    if (this.type === 'checkbox') this.checked = !this.checked;
    else if (this.type === 'radio') this.checked = true;
    this.events.push('click');
    this.events.push('change');
  }
}

// form-value.js 以裸标识符引用 document/InputEvent/Event/HTML*Element（页面环境的全局），
// 必须像 recorder 测试那样逐个作为参数传入：new Function('globalThis', ...) 只遮蔽
// globalThis 这一个名字，其余自由标识符仍会解析到 Node 真实全局而 ReferenceError。
function loadFormValue(refMap, { withTree = true } = {}) {
  const execCalls = [];
  const document = { execCommand: (...args) => { execCalls.push(args); return true; } };
  const InputEvent = class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } };
  const Event = class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } };
  const HTMLInputElement = class {};
  const HTMLTextAreaElement = class {};
  const sandbox = withTree
    ? { __accessibilityTree: { getElementByRef: (ref) => refMap.get(ref) ?? null } }
    : {};
  // eslint-disable-next-line no-new-func
  const factory = new Function(
    'globalThis', 'document', 'InputEvent', 'Event', 'HTMLInputElement', 'HTMLTextAreaElement',
    SRC + '\n;return globalThis.__formValue;',
  );
  const mod = factory(sandbox, document, InputEvent, Event, HTMLInputElement, HTMLTextAreaElement);
  return { mod, execCalls };
}

// ── 文本输入：原生 setter + InputEvent ───────────────────────────────────────

test('文本 input 走原生 setter 并派发 input+change（React 受控组件可感知）', () => {
  const el = new MockElement('input', { type: 'text', name: 'user' });
  const { mod } = loadFormValue(new Map([['ref_1', el]]));
  const res = mod.set('ref_1', 'alice');
  assert.equal(res.success, true);
  assert.equal(res.fieldName, 'user');
  assert.equal(el.value, 'alice');
  // 关键：input 事件先于 change，且 input 用 InputEvent（带 inputType）
  assert.deepEqual(el.events, ['input', 'change']);
});

test('textarea 同样走原生 setter 路径', () => {
  const el = new MockElement('textarea', { id: 'note' });
  const { mod } = loadFormValue(new Map([['ref_2', el]]));
  const res = mod.set('ref_2', '多行\n文本');
  assert.equal(res.success, true);
  assert.equal(res.fieldName, 'note'); // name 为空时退到 id
  assert.equal(el.value, '多行\n文本');
  assert.deepEqual(el.events, ['input', 'change']);
});

// ── checkbox/radio：必须走 click（B14）───────────────────────────────────────

test('checkbox 走 click 而非只发 change（React onChange 映射自 click）', () => {
  const el = new MockElement('input', { type: 'checkbox', checked: false });
  const { mod } = loadFormValue(new Map([['ref_3', el]]));
  const res = mod.set('ref_3', true);
  assert.equal(res.success, true);
  assert.equal(el.checked, true);
  // 旧实现只 dispatchEvent(change)，React 收不到；现在必须有 click
  assert.ok(el.events.includes('click'), 'checkbox 应触发 click 事件');
  assert.equal(el.clickCount, 1);
});

test('checkbox 传字符串 "true"/"checked"/"1" 都视为选中', () => {
  for (const v of [true, 'true', 'checked', 1, '1']) {
    const el = new MockElement('input', { type: 'checkbox', checked: false });
    const { mod } = loadFormValue(new Map([['r', el]]));
    mod.set('r', v);
    assert.equal(el.checked, true, `值 ${JSON.stringify(v)} 应选中`);
  }
});

test('checkbox 传 false/其他值取消选中', () => {
  const el = new MockElement('input', { type: 'checkbox', checked: true });
  const { mod } = loadFormValue(new Map([['r', el]]));
  mod.set('r', false);
  assert.equal(el.checked, false);
});

test('checkbox 已是目标状态时不重复 click（重复 click 会把它改回去）', () => {
  const el = new MockElement('input', { type: 'checkbox', checked: true });
  const { mod } = loadFormValue(new Map([['r', el]]));
  const res = mod.set('r', true);
  assert.equal(res.success, true);
  assert.equal(el.clickCount, 0, '已选中的 checkbox 传 true 不应再 click');
  assert.equal(el.checked, true);
});

test('radio 走 click 置为选中', () => {
  const el = new MockElement('input', { type: 'radio', checked: false });
  const { mod } = loadFormValue(new Map([['r', el]]));
  mod.set('r', true);
  assert.equal(el.checked, true);
  assert.equal(el.clickCount, 1);
});

// ── select ────────────────────────────────────────────────────────────────────

test('select 按 value 匹配选项并派发 change', () => {
  const el = new MockElement('select', {
    options: [{ value: 'bj', text: '北京' }, { value: 'sh', text: '上海' }],
  });
  const { mod } = loadFormValue(new Map([['r', el]]));
  const res = mod.set('r', 'sh');
  assert.equal(res.success, true);
  assert.equal(el.value, 'sh');
  assert.deepEqual(el.events, ['change']);
});

test('select 按可见 text 匹配（中文选项文案可直接命中）', () => {
  const el = new MockElement('select', {
    options: [{ value: 'bj', text: '北京' }, { value: 'sh', text: '上海' }],
  });
  const { mod } = loadFormValue(new Map([['r', el]]));
  mod.set('r', '上海');
  assert.equal(el.value, 'sh');
});

test('select 找不到选项时报 Option not found', () => {
  const el = new MockElement('select', { options: [{ value: 'bj', text: '北京' }] });
  const { mod } = loadFormValue(new Map([['r', el]]));
  const res = mod.set('r', '广州');
  assert.equal(res.success, false);
  assert.equal(res.error, 'Option not found');
});

// ── 边界与错误 ────────────────────────────────────────────────────────────────

test('file input 拒绝并提示改用 file_upload', () => {
  const el = new MockElement('input', { type: 'file' });
  const { mod } = loadFormValue(new Map([['r', el]]));
  const res = mod.set('r', 'x');
  assert.equal(res.success, false);
  assert.match(res.error, /file_upload/);
});

test('contenteditable 走 execCommand（focus+selectAll+insertText）', () => {
  const el = new MockElement('div', { editable: true });
  const { mod, execCalls } = loadFormValue(new Map([['r', el]]));
  const res = mod.set('r', '富文本内容');
  assert.equal(res.success, true);
  const cmds = execCalls.map((c) => c[0]);
  assert.deepEqual(cmds, ['selectAll', 'insertText']);
});

test('非表单控件报 not a form control', () => {
  const el = new MockElement('div');
  const { mod } = loadFormValue(new Map([['r', el]]));
  const res = mod.set('r', 'x');
  assert.equal(res.success, false);
  assert.match(res.error, /is not a form control/);
});

test('ref 不存在时报 not-found（供调用方换候选提示）', () => {
  const { mod } = loadFormValue(new Map());
  const res = mod.set('ref_404', 'x');
  assert.equal(res.success, false);
  assert.equal(res.error, 'not-found');
});

test('__accessibilityTree 缺失时报错而非崩溃', () => {
  const { mod } = loadFormValue(new Map(), { withTree: false });
  const res = mod.set('r', 'x');
  assert.equal(res.success, false);
  assert.match(res.error, /Accessibility tree not available/);
});

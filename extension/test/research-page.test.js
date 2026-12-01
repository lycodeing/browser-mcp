import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'content-scripts');
const source = readFileSync(path.join(DIR, 'research-tools.js'), 'utf8');
const textUtilsSource = readFileSync(path.join(DIR, 'text-utils.js'), 'utf8');

function load(html) {
  const dom = new JSDOM(html, { url: 'https://example.test/', runScripts: 'outside-only' });
  const { window } = dom;
  const refs = new Map();
  let seq = 0;
  // 与真实注入顺序一致：text-utils 先于 research-tools，isSecretField 走共享真源。
  window.eval(textUtilsSource);
  window.globalThis.__accessibilityTree = {
    getOrAssignRef(el) { if (!refs.has(el)) refs.set(el, `ref_${++seq}`); return refs.get(el); },
  };
  // jsdom 不做布局，显式尺寸模拟可见元素；display:none 仍走真实样式判断。
  for (const el of window.document.querySelectorAll('*')) {
    el.getBoundingClientRect = () => ({ width: 100, height: 20, left: 0, top: 0 });
  }
  window.eval(source);
  return window.globalThis.__researchTools;
}

test('普通 span.link-text 可返回现有 ref，不要求 button 或 ARIA role', () => {
  const tools = load('<span class="link-text">前往绑定</span>');
  assert.deepEqual(JSON.parse(JSON.stringify(tools.findTextTarget({ text: '前往绑定' }).matches)), [
    { ref: 'ref_1', tag: 'span', text: '前往绑定' },
  ]);
});

test('文本点击在 withinText 行内消歧，不会选择另一行的同名链接', () => {
  const tools = load('<section><p>虚拟MFA <span>前往绑定</span></p><p>安全密钥 <span>前往绑定</span></p></section>');
  const result = tools.findTextTarget({ text: '前往绑定', withinText: '虚拟MFA' });
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].ref, 'ref_1');
});

test('多个可见匹配返回候选而非默认点击第一个', () => {
  const tools = load('<button>确定</button><button>确定</button>');
  const result = tools.findTextTarget({ text: '确定' });
  assert.equal(result.matches.length, 2);
});

test('精确匹配默认不命中容器或部分文本', () => {
  const tools = load('<div><span>前往绑定</span><span>前往绑定设备</span></div>');
  const result = tools.findTextTarget({ text: '前往绑定' });
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].tag, 'span');
});

test('inspect_form 摘要可见弹窗控件、开关和 select 选项', () => {
  const tools = load(`<div role="dialog"><h2>登录保护设置</h2>
    <span class="ti3-switch ti3-switch-off" tabindex="0"></span>
    <input name="loginCodeItem" required inputmode="numeric">
    <select name="method"><option value="sms">手机</option><option value="mfa" selected>虚拟MFA或安全密钥</option></select>
    <button>确定</button><button style="display:none">隐藏</button></div>`);
  const result = tools.inspectForm();
  assert.equal(result.title, '登录保护设置');
  const sw = result.fields.find(f => f.tag === 'span');
  assert.equal(sw.on, false);
  assert.equal(result.fields.find(f => f.name === 'loginCodeItem').required, true);
  assert.equal(result.fields.find(f => f.name === 'method').value, 'mfa');
  assert.equal(result.fields.find(f => f.name === 'method').options.length, 2);
  assert.ok(!result.fields.some(f => f.label === '隐藏'));
});

test('inspect_form 默认只说明密码有值，includeValues 也不暴露密码', () => {
  const tools = load('<div role="dialog"><input type="password" value="secret"><input name="device" value="demo"></div>');
  const result = tools.inspectForm({ includeValues: true });
  assert.equal(result.fields[0].hasValue, true);
  assert.equal(result.fields[0].value, undefined);
  assert.equal(result.fields[1].value, 'demo');
});

test('无可见弹窗时明确提示改用 page，不返回误导性的空表单', () => {
  const tools = load('<main><input name="page-field"></main>');
  assert.match(tools.inspectForm().message, /No visible dialog/);
  assert.equal(tools.inspectForm({ scope: 'page' }).fields.length, 1);
});

test('I5: withinText 在深层嵌套（span>i>b）中仍命中唯一目标', () => {
  const tools = load('<div>虚拟MFA <span><i><b>前往绑定</b></i></span></div><div>安全密钥 <span><i><b>前往绑定</b></i></span></div>');
  const result = tools.findTextTarget({ text: '前往绑定', withinText: '虚拟MFA' });
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].tag, 'b');
});

test('I5: Shadow DOM 内的候选可跨边界找到作用域文本', () => {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://example.test/', runScripts: 'outside-only' });
  const { window } = dom;
  const refs = new Map(); let seq = 0;
  window.eval(textUtilsSource);
  window.globalThis.__accessibilityTree = { getOrAssignRef(el) { if (!refs.has(el)) refs.set(el, `ref_${++seq}`); return refs.get(el); } };
  const host = window.document.getElementById('host');
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<p>虚拟MFA <span>前往绑定</span></p>';
  for (const el of [...window.document.querySelectorAll('*'), ...shadow.querySelectorAll('*')]) {
    el.getBoundingClientRect = () => ({ width: 100, height: 20, left: 0, top: 0 });
  }
  window.eval(readFileSync(path.join(DIR, 'research-tools.js'), 'utf8'));
  const result = window.globalThis.__researchTools.findTextTarget({ text: '前往绑定', withinText: '虚拟MFA' });
  assert.equal(result.matches.length, 1);
});

test('I6: includeValues 对 type=text 的秘密/验证码字段也只回 hasValue', () => {
  const tools = load(`<div role="dialog">
    <input type="text" name="mfaSecret" value="TOPSECRETSEED">
    <input type="text" name="smsCode" inputmode="numeric" value="123456">
    <input type="text" autocomplete="one-time-code" value="654321">
    <input name="device" value="demo"></div>`);
  const result = tools.inspectForm({ includeValues: true });
  const byName = n => result.fields.find(f => f.name === n);
  assert.equal(byName('mfaSecret').value, undefined);
  assert.equal(byName('mfaSecret').hasValue, true);
  assert.equal(byName('smsCode').value, undefined);
  assert.equal(result.fields.find(f => f.label === '').value, undefined);
  assert.equal(byName('device').value, 'demo');
  assert.ok(!JSON.stringify(result).includes('TOPSECRETSEED'));
});

test('M4: 字段数恰好等于 maxFields 时不误报 truncated', () => {
  const tools = load('<div role="dialog"><input name="a"><input name="b"></div>');
  assert.equal(tools.inspectForm({ maxFields: 2 }).truncated, false);
  assert.equal(tools.inspectForm({ maxFields: 1 }).truncated, true);
});

test('N2: SECRET_FIELD 与 SECRET_KEY 同口径，ticket/jwt/sessionId/signature/apiKey/code 字段不返回值', () => {
  const tools = load(`<div role="dialog">
    <input type="text" name="ticket" value="ST-LEAK">
    <input type="text" name="jwt" value="J-LEAK">
    <input type="text" name="sessionId" value="S-LEAK">
    <input type="text" name="signature" value="SIG-LEAK">
    <input type="text" name="apiKey" value="K-LEAK">
    <input type="text" name="code" value="C-LEAK">
    <input type="text" name="author" value="Tolkien"></div>`);
  const result = tools.inspectForm({ includeValues: true });
  const text = JSON.stringify(result);
  for (const secret of ['ST-LEAK', 'J-LEAK', 'S-LEAK', 'SIG-LEAK', 'K-LEAK', 'C-LEAK']) {
    assert.ok(!text.includes(secret), `不应泄漏: ${secret}`);
  }
  assert.equal(result.fields.find(f => f.name === 'author').value, 'Tolkien');
});

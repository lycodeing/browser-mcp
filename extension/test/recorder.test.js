// recorder.js 的测试：node --test 环境，手动 mock 最小 DOM（document/Element/Event），
// 验证 buildTargetDescriptor 各字段提取、cssPath 构建（id 停止 / nth-of-type / 8 层上限）、
// input 300ms debounce 合并、IME 组合期挂起、密码框脱敏、start/stop 生命周期与幂等守卫。
// 注入方式与真实页面一致：受控求值 IIFE 后从 globalThis.__recorder 取实例。
// MockEvent 用原型 getter 还原真实 Event 语义（见其注释），防「spread 事件丢字段」类回归。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RECORDER_SRC = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'content-scripts', 'recorder.js'),
  'utf8',
);
const TEXT_UTILS_SRC = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'content-scripts', 'text-utils.js'),
  'utf8',
);

// ── 最小 DOM mock ─────────────────────────────────────────────────────────────
// 覆盖 recorder 用到的 API：tagName/children/parentElement/id/attributes/
// getBoundingClientRect/innerText/appendChild/removeEventListener。

class MockElement {
  constructor(tag, { id = '', attrs = {}, text = '', value = '', type = '' } = {}) {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.id = id;
    this._attrs = attrs;
    this._text = text;
    this.value = value;
    if (type) this.type = type;
    this.children = [];
    this.parentElement = null;
    this.style = { cssText: '' };
    this._listeners = {};
  }

  get innerText() { return this._text; }
  get textContent() { return this._text; }

  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null; }
  setAttribute(name, v) { this._attrs[name] = String(v); }

  getBoundingClientRect() { return { left: 10, top: 20, width: 100, height: 40 }; }

  appendChild(child) {
    this.children.push(child);
    child.parentElement = this; // remove() 依赖 parentElement 摘除自身
    return child;
  }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); }

  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) {
    this._listeners[type] = (this._listeners[type] || []).filter(f => f !== fn);
  }

  // 测试辅助：构造 DOM 树
  add(...kids) {
    for (const k of kids) {
      k.parentElement = this;
      this.children.push(k);
    }
    return this;
  }
}

function buildDocument({ bodyKids = [] } = {}) {
  const doc = new MockElement('document');
  doc.nodeType = 9;
  doc.body = new MockElement('body');
  doc.documentElement = new MockElement('html');
  doc.head = new MockElement('head');
  doc.body.add(...bodyKids);
  doc._listeners = {};
  doc.addEventListener = (type, fn) => { (doc._listeners[type] ||= []).push(fn); };
  doc.removeEventListener = () => {};
  doc.getElementById = () => null;
  doc.createElement = (tag) => new MockElement(tag);
  return doc;
}

// 受控环境里求值 recorder.js IIFE；mock document 注入后 globalThis 用独立对象承载
// （recorder.js 运行时读的 globalThis.__recorderFrameId 就写在这个 sandbox 上）
function loadRecorder({ doc, frameId } = {}) {
  const sandbox = { setTimeout, clearTimeout, Date, Math, JSON, Error, Promise };
  if (frameId !== undefined) sandbox.__recorderFrameId = frameId;
  // 与真实注入顺序一致：text-utils 先于 recorder，秘密字段判定走共享 isSecretField。
  // eslint-disable-next-line no-new-func
  new Function('globalThis', TEXT_UTILS_SRC)(sandbox);
  // eslint-disable-next-line no-new-func
  const factory = new Function('globalThis', 'document', RECORDER_SRC
    + '\n;return globalThis.__recorder;');
  const recorder = factory(sandbox, doc);
  return { recorder, sandbox, doc };
}

// 真实 DOM Event 的 type/key/target/isComposing 都是**原型 getter**，不是自有可枚举
// 属性——`{...e}` 只能复制自有属性，展开后这些字段全为 undefined。mock 必须还原这一
// 语义，否则被测代码里"spread 事件对象"的写法在测试中看不出错（真实浏览器必然出错）。
class MockEvent {
  constructor(type, target, extra = {}) {
    this._type = type;
    this._target = target;
    this._extra = extra;
  }
  get type() { return this._type; }
  get target() { return this._target; }
  get key() { return this._extra.key; }
  get keyCode() { return this._extra.keyCode; }
  get isComposing() { return !!this._extra.isComposing; }
}

// 直接派发一个事件给 document 捕获监听器（mock 不做冒泡，等价于捕获阶段收到）
function dispatch(doc, type, target, extra = {}) {
  const e = new MockEvent(type, target, extra);
  for (const fn of doc._listeners[type] || []) fn(e);
}

// ── 生命周期 ─────────────────────────────────────────────────────────────────

test('start/stop 控制 isRecording，stop 后事件不再上报', () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  assert.equal(recorder.isRecording, false);

  const events = [];
  recorder.start((r) => events.push(r));
  assert.equal(recorder.isRecording, true);

  const btn = new MockElement('button', { text: '保存' });
  dispatch(doc, 'click', btn);
  assert.equal(events.length, 1);

  recorder.stop();
  assert.equal(recorder.isRecording, false);
  dispatch(doc, 'click', btn);
  assert.equal(events.length, 1); // stop 后不再累计
});

test('幂等守卫：同一环境重复执行脚本时保留首个 __recorder 实例', () => {
  const doc = buildDocument();
  const sandbox = { setTimeout, clearTimeout, Date, Math, JSON, Error, Promise };
  const factory = new Function('globalThis', 'document', RECORDER_SRC + '\n;return globalThis.__recorder;');
  const first = factory(sandbox, doc);
  const second = factory(sandbox, doc); // 守卫生效：第二次求值直接跳过
  assert.equal(second, first);
  assert.notEqual(second, 'recreated');
  assert.equal(typeof second.start, 'function');
});

// ── buildTargetDescriptor 字段提取 ────────────────────────────────────────────

test('buildTargetDescriptor：各字段提取（text/aria/placeholder/role/tag/frameId）', () => {
  const input = new MockElement('input', {
    attrs: { placeholder: '用户名', 'aria-label': '账号输入框', role: 'textbox', type: 'text' },
  });
  input.value = 'alice';
  const doc = buildDocument({ bodyKids: [input] });
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  dispatch(doc, 'click', input);

  const { step } = events[0];
  assert.equal(step.tool, 'click');
  const t = step.args.target;
  assert.equal(t.tag, 'input');
  assert.equal(t.ariaLabel, '账号输入框');
  assert.equal(t.placeholder, '用户名');
  assert.equal(t.role, 'textbox'); // 显式 role 优先
  assert.equal(t.cssPath, 'body > input');
  assert.equal(step.note, '点击「账号输入框」');
});

test('buildTargetDescriptor：无显式 role 时从 tag 推断（button→button, a→link, checkbox→checkbox）', () => {
  const btn = new MockElement('button', { text: '提交订单' });
  const a = new MockElement('a', { text: '首页' });
  const cb = new MockElement('input', { attrs: { type: 'checkbox' } });
  cb.type = 'checkbox';
  const doc = buildDocument({ bodyKids: [btn, a, cb] });
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  dispatch(doc, 'click', btn);
  dispatch(doc, 'click', a);
  dispatch(doc, 'click', cb);

  assert.equal(events[0].step.args.target.role, 'button');
  assert.equal(events[1].step.args.target.role, 'link');
  assert.equal(events[2].step.args.target.role, 'checkbox');
  assert.equal(events[0].step.args.target.text, '提交订单');
});

test('buildTargetDescriptor：text 归一空白并截断到 100 字符（与回放搜索口径一致）', () => {
  const long = 'x'.repeat(200);
  const btn = new MockElement('button', { text: `  多个   空白\n换行\t制表 ${long}` });
  const doc = buildDocument({ bodyKids: [btn] });
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  dispatch(doc, 'click', btn);
  const t = events[0].step.args.target;
  assert.ok(t.text.startsWith('多个 空白 换行 制表'));
  assert.equal(t.text.length, 100);
});

// 录制侧存进 flow 的文本上限，与回放侧 searchElements 返回的 text 上限必须一致：
// background.js 的 findElementByTarget 对两者做全等比较，上限漂移会让超过较短上限的
// 长 label（长链接、长 aria-label）第一级 text 定位必然失败，直接退化到 cssPath。
// 两个文件是各自独立的 IIFE 内容脚本，无法共享模块，只能靠这个契约测试锁住。
test('录制与回放两侧的文本截断上限一致（防口径漂移）', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'content-scripts');
  const rec = readFileSync(path.join(dir, 'recorder.js'), 'utf8');
  const bridge = readFileSync(path.join(dir, 'page-bridge.js'), 'utf8');

  const recCap = Number(rec.match(/const TARGET_TEXT_CAP = (\d+);/)?.[1]);
  const bridgeCap = Number(bridge.match(/const SEARCH_TEXT_CAP = (\d+);/)?.[1]);
  assert.ok(Number.isInteger(recCap), 'recorder.js 应定义 TARGET_TEXT_CAP');
  assert.ok(Number.isInteger(bridgeCap), 'page-bridge.js 应定义 SEARCH_TEXT_CAP');
  assert.equal(recCap, bridgeCap, `录制截断 ${recCap} ≠ 回放截断 ${bridgeCap}，长文本定位会失效`);

  const bg = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'background.js'), 'utf8');
  const bgCap = Number(bg.match(/const TARGET_TEXT_CAP = (\d+);/)?.[1]);
  assert.equal(bgCap, recCap, `background.js 比较截断 ${bgCap} ≠ 录制截断 ${recCap}`);
});

test('buildTargetDescriptor：子 frame 场景挂上 __recorderFrameId', () => {
  const doc = buildDocument();
  // frameId 由 background 激活时写进 frame 环境的 __recorderFrameId（沙箱即该 frame 的 globalThis）
  const { recorder } = loadRecorder({ doc, frameId: 3 });
  const events = [];
  recorder.start((r) => events.push(r));
  dispatch(doc, 'click', new MockElement('button', { text: 'ok' }));
  assert.equal(events[0].step.args.target.frameId, 3);
});

// ── cssPath 构建 ─────────────────────────────────────────────────────────────

test('cssPath：同级多个相同 tag 时加 :nth-of-type(n)', () => {
  const link1 = new MockElement('a', { text: '第一页' });
  const link2 = new MockElement('a', { text: '第二页' });
  const nav = new MockElement('nav');
  nav.add(link1, link2);
  const doc = buildDocument({ bodyKids: [nav] });
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  dispatch(doc, 'click', link2);
  assert.equal(events[0].step.args.target.cssPath, 'body > nav > a:nth-of-type(2)');
});

test('cssPath：父元素子节点 tag 混合时序号按同 tag 计（nth-child 会错位）', () => {
  // [div, a, a]：第二个 a 在同 tag 兄弟中是第 1 个。
  // 用 :nth-child(1) 会匹配到 div（匹配失败），:nth-of-type(1) 才正确指向第一个 a；
  // 这里断言第二个 a 得到 nth-of-type(2)，确保序号语义与选择器伪类一致。
  const spacer = new MockElement('div', { text: 'x' });
  const link1 = new MockElement('a', { text: '首页' });
  const link2 = new MockElement('a', { text: '末页' });
  const nav = new MockElement('nav');
  nav.add(spacer, link1, link2);
  const doc = buildDocument({ bodyKids: [nav] });
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  dispatch(doc, 'click', link2);
  assert.equal(events[0].step.args.target.cssPath, 'body > nav > a:nth-of-type(2)');

  events.length = 0;
  dispatch(doc, 'click', link1);
  assert.equal(events[0].step.args.target.cssPath, 'body > nav > a:nth-of-type(1)');
});

test('cssPath：遇 id 用 #id 并停止向上', () => {
  // 可交互的 a 放在带 id 的容器里：cssPath 到 #id 就停，不再向上找 section
  const link = new MockElement('a', { text: 'go' });
  const p = new MockElement('p');
  const wrap = new MockElement('div', { id: 'main-wrap' });
  const outer = new MockElement('section');
  outer.add(wrap);
  wrap.add(p);
  p.add(link);
  const doc = buildDocument({ bodyKids: [outer] });
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  dispatch(doc, 'click', link);
  assert.equal(events[0].step.args.target.cssPath, '#main-wrap > p > a');
});

test('cssPath：最多 8 层，超深嵌套截断', () => {
  let cur = new MockElement('div');
  const chain = [cur];
  for (let i = 0; i < 15; i++) {
    const next = new MockElement('div');
    cur.add(next);
    chain.push(next);
    cur = next;
  }
  const leaf = new MockElement('button', { text: 'deep' });
  cur.add(leaf);

  const doc = buildDocument({ bodyKids: [chain[0]] });
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));
  dispatch(doc, 'click', leaf);

  const parts = events[0].step.args.target.cssPath.split(' > ');
  assert.ok(parts.length <= 8, `cssPath 层数应 ≤ 8，实际 ${parts.length}`);
  assert.equal(parts[parts.length - 1], 'button');
});

test('cssPath：同级唯一 tag 不带 nth-child', () => {
  const only = new MockElement('button', { text: '唯一' });
  const bar = new MockElement('nav');
  bar.add(only);
  const doc = buildDocument({ bodyKids: [bar] });
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));
  dispatch(doc, 'click', only);
  assert.equal(events[0].step.args.target.cssPath, 'body > nav > button');
});

// ── debounce 合并 ────────────────────────────────────────────────────────────

test('input debounce：300ms 内连续输入只发一次，值为最后一次', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const input = new MockElement('input', { attrs: { placeholder: '搜索' } });
  input.value = 'a';
  dispatch(doc, 'input', input);
  input.value = 'ab';
  dispatch(doc, 'input', input);
  input.value = 'abc';
  dispatch(doc, 'input', input);

  assert.equal(events.length, 0); // 静默期未到，先不发
  await new Promise(r => setTimeout(r, 360));
  assert.equal(events.length, 1);
  assert.equal(events[0].step.tool, 'form_input');
  assert.equal(events[0].step.args.value, 'abc');
  assert.equal(events[0].step.note, '填写「搜索」');
  assert.equal(events[0].type, 'input');
});

test('input debounce：切换输入框时上一笔立即发出', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const input1 = new MockElement('input', { attrs: { placeholder: '账号' } });
  input1.value = 'alice';
  dispatch(doc, 'input', input1);

  const input2 = new MockElement('input', { attrs: { placeholder: '密码' } });
  input2.value = 'secret';
  dispatch(doc, 'input', input2);

  assert.equal(events.length, 1); // 第一笔在换框瞬间被冲出
  assert.equal(events[0].step.args.target.placeholder, '账号');
  await new Promise(r => setTimeout(r, 360));
  assert.equal(events.length, 2);
  assert.equal(events[1].step.args.target.placeholder, '密码');
});

test('click 事件触发时 pending input 立即发出（顺序在前）', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const input = new MockElement('input', { attrs: { placeholder: '搜索' } });
  input.value = 'query';
  dispatch(doc, 'input', input);
  dispatch(doc, 'click', new MockElement('button', { text: '搜索' }));

  assert.equal(events.length, 2);
  assert.equal(events[0].step.tool, 'form_input'); // 输入先落地
  assert.equal(events[1].step.tool, 'click');
  await new Promise(r => setTimeout(r, 360));
  assert.equal(events.length, 2); // debounce 已清空，不重复发
});

test('stop 时 pending input 补发，不丢最后一步', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const input = new MockElement('input', { attrs: { placeholder: '备注' } });
  input.value = 'final';
  dispatch(doc, 'input', input);
  assert.equal(events.length, 0);
  recorder.stop();
  assert.equal(events.length, 1);
  assert.equal(events[0].step.args.value, 'final');
});

// ── 密码脱敏 ─────────────────────────────────────────────────────────────────

test('密码框的 value 替换为 {{password}} 占位符（S16）', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const pwd = new MockElement('input', { attrs: { type: 'password', placeholder: '密码' } });
  pwd.type = 'password';
  pwd.value = 'p@ssw0rd!';
  dispatch(doc, 'input', pwd);
  await new Promise(r => setTimeout(r, 360));

  assert.equal(events.length, 1);
  // 占位符而非 REDACATED：回放时由调用方注入实值，凭据因此不进 flows JSON / GIF / 上下文
  assert.equal(events[0].step.args.value, '{{password}}');
  assert.notEqual(events[0].step.args.value, 'p@ssw0rd!', '明文绝不能落入录制步骤');
  assert.match(events[0].step.note, /密码，回放时注入/, 'note 应提示该步需要注入密码');
});

test('非密码 input 的 value 原样记录', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const txt = new MockElement('input', { attrs: { type: 'text' } });
  txt.value = 'hello world';
  dispatch(doc, 'input', txt);
  await new Promise(r => setTimeout(r, 360));
  assert.equal(events[0].step.args.value, 'hello world');
});

// ── 事件过滤 ─────────────────────────────────────────────────────────────────

test('keydown 只录导航键，普通字符键被忽略', () => {
  const input = new MockElement('input', { attrs: { placeholder: '搜索' } });
  const doc = buildDocument({ bodyKids: [input] });
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  dispatch(doc, 'keydown', input, { key: 'a' });
  dispatch(doc, 'keydown', input, { key: 'Enter' }); // 输入框内 Enter 交给 submit 兜底
  dispatch(doc, 'keydown', input, { key: 'Escape' });
  dispatch(doc, 'keydown', input, { key: 'ArrowDown' });

  assert.equal(events.length, 2);
  assert.deepEqual(events.map(e => e.step.args.key), ['Escape', 'ArrowDown']);
  assert.equal(events[0].step.note, '按 Escape');
});

test('form 上的 Enter 记为提交表单，submit 事件同样映射为 key Enter', () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const form = new MockElement('form');
  dispatch(doc, 'keydown', form, { key: 'Enter' });
  dispatch(doc, 'submit', form);

  assert.equal(events.length, 2);
  assert.equal(events[0].step.tool, 'key');
  assert.equal(events[0].step.note, '提交表单');
  assert.equal(events[1].step.args.key, 'Enter');
  assert.equal(events[1].step.note, '提交表单');
});

test('click 落在纯文本上时上溯可交互祖先', () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const label = new MockElement('span', { text: '点我' });
  const btn = new MockElement('button');
  btn.add(label);
  dispatch(doc, 'click', label);

  assert.equal(events.length, 1);
  assert.equal(events[0].step.args.target.tag, 'button');
});

test('非交互元素与非 input 元素的事件被忽略', () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  dispatch(doc, 'click', new MockElement('div', { text: '纯文本' }));
  dispatch(doc, 'input', new MockElement('div'));
  assert.equal(events.length, 0);
});

// ── IME 组合输入（中文场景核心路径）─────────────────────────────────────────

test('IME 组合期的 input 不录，compositionend 后只录最终中文值', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const input = new MockElement('input', { attrs: { placeholder: '搜索' } });
  doc.body.add(input);

  // 拼音逐键：每个 compositionupdate 都伴随一个 isComposing 的 input 事件
  dispatch(doc, 'compositionstart', input);
  input.value = 'ni';
  dispatch(doc, 'input', input, { isComposing: true });
  input.value = 'nihao';
  dispatch(doc, 'input', input, { isComposing: true });
  // 选词停顿超过 debounce 窗口也不该发出中间态
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(events.length, 0, '组合期间不应录到拼音中间态');

  // 上屏：组合结束后值变为中文
  input.value = '你好';
  dispatch(doc, 'compositionend', input);
  await new Promise((r) => setTimeout(r, 400));

  assert.equal(events.length, 1, '应只录一笔最终值');
  assert.equal(events[0].step.tool, 'form_input');
  assert.equal(events[0].step.args.value, '你好');
});

test('isComposing 的 keydown（选词 Enter / 取消 Escape）不录成按键步骤', () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  // contenteditable 富文本：IME 确认 Enter 的 target 不是 input/textarea，
  // 单靠"输入框内 Enter 不录"的规则挡不住，必须查 isComposing/keyCode 229
  const editor = new MockElement('div', { attrs: { role: 'textbox' } });
  editor.isContentEditable = true;
  doc.body.add(editor);

  dispatch(doc, 'keydown', editor, { key: 'Enter', isComposing: true });
  dispatch(doc, 'keydown', editor, { key: 'Escape', keyCode: 229 });
  assert.equal(events.length, 0, '组合期按键不应成步');

  // 组合结束后的真实按键照常录制
  dispatch(doc, 'keydown', editor, { key: 'Escape' });
  assert.equal(events.length, 1);
  assert.equal(events[0].step.args.key, 'Escape');
});

test('组合期标志随 stop 复位，下次录制不受残留状态影响', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  const input = new MockElement('input', { attrs: { placeholder: '备注' } });
  doc.body.add(input);

  recorder.start((r) => events.push(r));
  dispatch(doc, 'compositionstart', input); // 未收到 compositionend 就停止
  recorder.stop();

  recorder.start((r) => events.push(r));
  input.value = '中文';
  dispatch(doc, 'input', input); // 若 composing 残留为 true，这里会被吞掉
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(events.length, 1);
  assert.equal(events[0].step.args.value, '中文');
});

test('change 只兜底 select，input 上的 change 不重复记录', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const select = new MockElement('select', { attrs: { 'aria-label': '城市' } });
  select.value = '上海';
  dispatch(doc, 'change', select);

  const input = new MockElement('input', { attrs: { placeholder: 'x' } });
  dispatch(doc, 'change', input); // input 元素的 change 被忽略
  await new Promise(r => setTimeout(r, 360));

  assert.equal(events.length, 1);
  assert.equal(events[0].step.args.target.tag, 'select');
  assert.equal(events[0].step.args.value, '上海');
});

// ── 高亮注入 ─────────────────────────────────────────────────────────────────

test('injectHighlight：click 红 / input 绿，2 秒后自动移除', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });

  const btn = new MockElement('button', { text: 'ok' });
  const r1 = recorder.injectHighlight(btn, 'click');
  assert.equal(r1.width, 100); // rect 来自 getBoundingClientRect 的 mock 值
  assert.equal(doc.body.children.length, 1);
  assert.ok(doc.body.children[0].style.cssText.includes('#ef4444')); // click 红框

  const r2 = recorder.injectHighlight({ left: 0, top: 0, width: 10, height: 10 }, 'input');
  assert.equal(r2.width, 10);
  assert.ok(doc.body.children[1].style.cssText.includes('#22c55e')); // input 绿框
  assert.match(doc.body.children[1].style.cssText, /position:fixed/);

  await new Promise(r => setTimeout(r, 2100));
  assert.equal(doc.body.children.length, 0); // 高亮框到期移除
});

// ── I3：composing 挂起状态的兜底复位 ─────────────────────────────────────────

test('组合中点击别处后录制不卡死（IME 未补发 compositionend 的场景）', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const input = new MockElement('input', { attrs: { placeholder: '搜索' } });
  const other = new MockElement('button', { text: '提交' });
  doc.body.add(input, other);

  // 开始拼音组合，但**不发 compositionend**（模拟 IME 异常或用户直接点击别处）
  dispatch(doc, 'compositionstart', input);
  input.value = 'ni';
  dispatch(doc, 'input', input, { isComposing: true });
  await new Promise(r => setTimeout(r, 400));
  assert.equal(events.length, 0, '组合中不应录中间态');

  // 用户直接点击别处——组合就此结束，录制必须恢复
  dispatch(doc, 'click', other);
  assert.equal(events.length, 1, '点击应被正常录制');
  assert.equal(events[0].step.tool, 'click');

  // 后续普通输入不再被吞（组合状态已复位）
  input.value = '你好';
  dispatch(doc, 'input', input);
  await new Promise(r => setTimeout(r, 400));
  assert.equal(events.length, 2, '复位后输入应照常录制');
  assert.equal(events[1].step.args.value, '你好');
});

test('组合状态超时后自动复位，不永久吞事件', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const input = new MockElement('input', { attrs: { placeholder: '备注' } });
  doc.body.add(input);

  // 在派发 compositionstart 之前冻结时间：recorder 记录 composingSince 用的就是
  // 同一个 Date.now()，提前冻结才能让"开始时间"落在过去，超时判断才成立
  const origNow = Date.now;
  const past = origNow() - 31000;
  Date.now = () => past;
  dispatch(doc, 'compositionstart', input);
  // 恢复真实时间（组合开始时间已停在 31 秒前）
  Date.now = origNow;

  input.value = '中间态';
  dispatch(doc, 'input', input); // 触发 isComposingNow 的超时判断
  await new Promise(r => setTimeout(r, 400));

  // 超时不吞：这一笔应被录下来（而不是被挂起状态吞掉）
  assert.ok(events.length >= 1, '超时后输入应恢复录制');
  assert.equal(events[events.length - 1].step.args.value, '中间态');
});

test('R3: type=text 秘密字段录制为 {{字段名}} 占位符，明文不进 flows', async () => {
  const doc = buildDocument();
  const { recorder } = loadRecorder({ doc });
  const events = [];
  recorder.start((r) => events.push(r));

  const code = new MockElement('input', { attrs: { type: 'text', name: 'smsCode', placeholder: '验证码' } });
  code.type = 'text';
  code.value = '998877';
  dispatch(doc, 'input', code);
  await new Promise(r => setTimeout(r, 360));

  assert.equal(events.length, 1);
  assert.equal(events[0].step.args.value, '{{smsCode}}');
  assert.ok(!JSON.stringify(events).includes('998877'));
  assert.match(events[0].step.note, /秘密字段，回放时注入/);
});

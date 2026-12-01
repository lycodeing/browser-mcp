// content-scripts/accessibility-tree.js 的测试：node --test 环境，mock 最小 DOM。
// read_page 是产品第一入口，此前在 npm test 中零覆盖（只有需真机 Chrome 的 fixture）。
// 重点验证：可见性剪枝、ABSORB 文本去重、ref 分配与 f<N>.ref_M 前缀无关的行式结构、
// 密码框脱敏、属性值的换行/引号转义（防撕裂行式格式）、maxChars 行边界截断。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { prefixTreeRefs } from '../lib/frames.js';

const SRC = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'content-scripts', 'accessibility-tree.js'),
  'utf8',
);
// text-utils.js 必须先于 accessibility-tree.js 注入（与 background.js 的 ensureCs 顺序一致），
// 否则 a11y 树会走降级分支，零宽剔除/码点截断路径得不到覆盖。
const TEXT_UTILS_SRC = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'content-scripts', 'text-utils.js'),
  'utf8',
);

// ── 最小 DOM mock ─────────────────────────────────────────────────────────────

class MockElement {
  constructor(tag, { id = '', attrs = {}, text = '', value = '', type = '', style = {}, rect = null } = {}) {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.id = id;
    this._attrs = attrs;
    this._text = text;
    this.value = value;
    this.type = type;
    this.disabled = !!attrs.disabled;
    this.checked = !!attrs.checked;
    this.children = [];
    this.parentElement = null;
    this.childNodes = [];
    this._style = style;
    this._rect = rect;
    this.shadowRoot = null;
  }
  // 真实 DOM 的 innerText 是渲染文本（含后代，且同一段文字只出现一次）。
  // 降噪规则依赖这一点判断容器是否"有文本"，mock 必须还原。
  get innerText() {
    // 若自身 _text 与唯一子元素文本相同，说明是同一段文字（真实 DOM 不会重复），只保留一份
    const kids = this.children.map((c) => c.innerText || c.textContent || '').filter(Boolean);
    if (this._text && kids.length === 1 && kids[0] === this._text) return this._text;
    return [this._text, ...kids].filter(Boolean).join(' ');
  }
  get textContent() { return this.innerText; }
  getAttribute(n) { return Object.prototype.hasOwnProperty.call(this._attrs, n) ? this._attrs[n] : null; }
  getBoundingClientRect() {
    return this._rect ?? { left: 0, top: 0, width: 100, height: 20 };
  }
  add(...kids) {
    for (const k of kids) { k.parentElement = this; this.children.push(k); }
    return this;
  }
  /** 加一个纯文本子节点（getOwnText 走 childNodes 的 nodeType 3 分支） */
  addText(s) { this.childNodes.push({ nodeType: 3, nodeValue: s }); return this; }
  assignedElements() { return []; }
}

const HIDDEN = { width: 0, height: 0 };

function loadTree({ body, withTextUtils = true } = {}) {
  const doc = {
    body: body ?? new MockElement('body'),
    documentElement: new MockElement('html'),
    getElementById: () => null,
  };
  const getComputedStyle = (el) => ({
    display: el._style.display ?? 'block',
    visibility: el._style.visibility ?? 'visible',
    opacity: el._style.opacity ?? '1',
  });
  const sandbox = {};
  // 先求值 text-utils.js，把 __textUtils 装进同一个 sandbox（模拟真实注入顺序）。
  // withTextUtils:false 用于验证依赖缺失时的降级分支仍可用。
  if (withTextUtils) {
    // eslint-disable-next-line no-new-func
    new Function('globalThis', TEXT_UTILS_SRC)(sandbox);
  }
  // eslint-disable-next-line no-new-func
  const factory = new Function('globalThis', 'document', 'getComputedStyle', 'WeakRef',
    SRC + '\n;return globalThis.__accessibilityTree;');
  const tree = factory(sandbox, doc, getComputedStyle, WeakRef);
  return { tree, doc, sandbox };
}

// 每个用例独立的 IIFE 实例（ref 计数器与 refMap 是模块级状态）
function fresh(bodyKids = [], opts = {}) {
  const body = new MockElement('body');
  body.add(...bodyKids);
  return loadTree({ body, ...opts });
}

// ── 行式结构与 ref ────────────────────────────────────────────────────────────

test('输出行式格式：[ref_N] role "text"，每元素一行', () => {
  const btn = new MockElement('button', { text: '提交订单' });
  const { tree } = fresh([btn]);
  const { tree: out, elementCount } = tree.generate();
  assert.equal(elementCount, 1);
  assert.equal(out, '[ref_1] button "提交订单"');
  assert.equal(out.split('\n').length, 1, '一个元素必须恰好一行（行式契约）');
});

test('ref 递增且 getElementByRef 能取回原元素', () => {
  const a = new MockElement('button', { text: 'A' });
  const b = new MockElement('button', { text: 'B' });
  const { tree } = fresh([a, b]);
  const out = tree.generate().tree;
  assert.match(out, /\[ref_1\] button "A"/);
  assert.match(out, /\[ref_2\] button "B"/);
  assert.equal(tree.getElementByRef('ref_1'), a);
  assert.equal(tree.getElementByRef('ref_2'), b);
  assert.equal(tree.getElementByRef('ref_999'), null, '未知 ref 返回 null 而非抛错');
});

test('同一元素重复 generate 复用同一 ref（find→click 链路依赖此稳定性）', () => {
  const btn = new MockElement('button', { text: 'ok' });
  const { tree } = fresh([btn]);
  const first = tree.generate().tree;
  const second = tree.generate().tree;
  // ref 必须稳定；第二轮起新元素标记（*）不会出现在同一个元素上——
  // 第一轮就是基准，第二轮该元素已在基准里，故两轮文本一致
  assert.equal(first, second);
  assert.ok(!first.startsWith('*'), '首轮不应标新元素（没有对比基准）');
  assert.equal(tree.getOrAssignRef(btn), 'ref_1');
});

test('嵌套层级用 2 空格缩进表达', () => {
  const inner = new MockElement('button', { text: '删除' });
  const form = new MockElement('form');
  form.add(inner);
  const { tree } = fresh([form]);
  const lines = tree.generate().tree.split('\n');
  assert.equal(lines[0], '[ref_1] form');
  assert.equal(lines[1], '  [ref_2] button "删除"');
});

// ── 可见性剪枝 ────────────────────────────────────────────────────────────────

test('display:none 的子树整体剪枝', () => {
  const hidden = new MockElement('button', { text: '看不见', style: { display: 'none' } });
  const visible = new MockElement('button', { text: '看得见' });
  const { tree } = fresh([hidden, visible]);
  const out = tree.generate().tree;
  assert.ok(!out.includes('看不见'), 'display:none 元素不应出现');
  assert.ok(out.includes('看得见'));
});

test('opacity:0 剪枝，visibility:hidden 只剪自身不剪子树', () => {
  const zero = new MockElement('button', { text: '透明', style: { opacity: '0' } });
  const wrap = new MockElement('div', { attrs: { role: 'group' }, style: { visibility: 'hidden' } });
  const child = new MockElement('button', { text: '子按钮' });
  wrap.add(child);
  const { tree } = fresh([zero, wrap]);
  const out = tree.generate().tree;
  assert.ok(!out.includes('透明'), 'opacity:0 整棵子树剪掉');
  assert.ok(!out.includes('group'), 'visibility:hidden 自身不输出');
  assert.ok(out.includes('子按钮'), 'visibility:hidden 的子元素仍可见（CSS 语义如此）');
});

test('零尺寸元素不输出', () => {
  const btn = new MockElement('button', { text: '零尺寸', rect: HIDDEN });
  const { tree } = fresh([btn]);
  assert.equal(tree.generate().tree, '');
});

// ── 密码脱敏（B12）────────────────────────────────────────────────────────────

test('密码框只报告有值、绝不输出明文', () => {
  const pwd = new MockElement('input', { type: 'password', attrs: { 'aria-label': '密码' } });
  pwd.value = 'S3cret!hunter2';
  const { tree } = fresh([pwd]);
  const out = tree.generate().tree;
  assert.ok(!out.includes('S3cret'), '密码明文绝不能进模型上下文');
  assert.ok(!out.includes('hunter2'));
  // 行内字段顺序为 role … value … "label"，value 与 label 不相邻
  assert.equal(out, '[ref_1] textbox value="••••" "密码"');
});

test('普通输入框照常显示值（只对 password 脱敏）', () => {
  const user = new MockElement('input', { type: 'text', attrs: { placeholder: '用户名' } });
  user.value = 'alice';
  const { tree } = fresh([user]);
  const out = tree.generate().tree;
  assert.match(out, /value="alice"/);
  assert.match(out, /"用户名"/);
});

// ── 行式结构完整性（B13）──────────────────────────────────────────────────────

test('value/label 里的换行被折叠，不把一行撕成多行', () => {
  const ta = new MockElement('textarea', { attrs: { 'aria-label': '第一行\n第二行' } });
  ta.value = '多行\n值\n内容';
  const { tree } = fresh([ta]);
  const out = tree.generate().tree;
  assert.equal(out.split('\n').length, 1, '换行会破坏 prefixTreeRefs 与截断预算');
  assert.ok(!out.includes('\n第二行'));
  assert.match(out, /value="多行 值 内容"/);
  assert.match(out, /"第一行 第二行"/);
});

test('value/label 里的双引号被转义，不提前闭合字段', () => {
  const el = new MockElement('input', { type: 'text', attrs: { 'aria-label': '说"你好"' } });
  el.value = 'a"b';
  const { tree } = fresh([el]);
  const out = tree.generate().tree;
  assert.match(out, /value="a&quot;b"/);
  assert.match(out, /"说&quot;你好&quot;"/);
  // 引号数量必须成对：字段闭合正确
  assert.equal((out.match(/"/g) || []).length % 2, 0, '未转义引号会让字段数变成奇数');
});

// ── ABSORB 去重与 filter ──────────────────────────────────────────────────────

test('ABSORB 标签的子孙文本不重复输出，只保留可交互子元素', () => {
  const span = new MockElement('span', { text: '立即提交' });
  const btn = new MockElement('button', { text: '立即提交' });
  btn.add(span);
  const { tree } = fresh([btn]);
  const out = tree.generate().tree;
  assert.equal((out.match(/立即提交/g) || []).length, 1, '文本只应出现一次（button 的 innerText）');
});

test('filter=interactive 只输出可交互元素', () => {
  const nav = new MockElement('nav');
  const link = new MockElement('a', { text: '首页' });
  nav.add(link);
  const { tree } = fresh([nav]);
  const all = tree.generate('all').tree;
  const inter = tree.generate('interactive').tree;
  assert.ok(all.includes('navigation'), 'all 模式保留结构节点');
  assert.ok(!inter.includes('navigation'), 'interactive 模式剔除 nav');
  assert.ok(inter.includes('首页'), 'interactive 模式保留链接');
});

test('role 优先取显式 role 属性，其次按 tag 推断', () => {
  // div 不是 ABSORB 标签，文本走 getOwnText（读 childNodes 的文本节点），
  // 与 button/a 走 innerText 的路径不同——这里两条都要覆盖
  const explicit = new MockElement('div', { attrs: { role: 'tab' } }).addText('标签一');
  const link = new MockElement('a', { text: '链接' });
  // h2 无显式 role、非 STRUCTURAL：wanted 判定依赖 own（getOwnText 读 childNodes），
  // 而输出文本走 ABSORB 分支的 innerText——两者都要有值才完整
  const heading = new MockElement('h2', { text: '标题' }).addText('标题');
  const { tree } = fresh([explicit, link, heading]);
  const out = tree.generate().tree;
  assert.match(out, /tab "标签一"/, '显式 role 覆盖 tag 推断（否则会是 div）');
  assert.match(out, /link "链接"/, 'a → link');
  assert.match(out, /heading "标题"/, 'h2 → heading');
});

// ── 截断与预算 ────────────────────────────────────────────────────────────────

test('maxChars 超限时在行边界截断，不切半个元素行', () => {
  const kids = [];
  for (let i = 0; i < 50; i++) kids.push(new MockElement('button', { text: `按钮${i}` }));
  const { tree } = fresh(kids);
  const { tree: out, truncated, elementCount } = tree.generate('all', 15, 200);
  assert.equal(truncated, true);
  assert.ok(out.length <= 200, `输出 ${out.length} 应 ≤ maxChars 200`);
  assert.ok(elementCount < 50, 'elementCount 应反映截断后的行数');
  const lines = out.split('\n');
  // 每行都是完整元素：以 [ref_ 开头，无半截行
  for (const line of lines) assert.match(line, /^\s*\[ref_\d+\] /, `半截行: ${JSON.stringify(line)}`);
});

test('maxDepth 限制层级深度', () => {
  let cur = new MockElement('button', { text: '最深层' });
  const leaf = cur;
  for (let i = 0; i < 6; i++) {
    const wrap = new MockElement('div', { attrs: { role: 'group' } });
    wrap.add(cur);
    cur = wrap;
  }
  const { tree } = fresh([cur]);
  const deep = tree.generate('all', 15).tree;
  const shallow = tree.generate('all', 2).tree;
  assert.ok(deep.includes('最深层'));
  assert.ok(!shallow.includes('最深层'), '浅 maxDepth 应截掉深层元素');
});

test('elementCount 恒等于实际输出行数（二次截断后也要同步）', () => {
  const kids = [];
  for (let i = 0; i < 50; i++) kids.push(new MockElement('button', { text: `按钮${i}` }));
  const { tree } = fresh(kids);
  // 不截断：50 行
  const full = tree.generate('all', 15, 50000);
  assert.equal(full.elementCount, 50);
  assert.equal(full.truncated, false);
  // 截断：elementCount 必须等于 split 后的真实行数，而非截断前的 ctx.lines.length
  for (const budget of [80, 200, 500, 1200]) {
    const res = tree.generate('all', 15, budget);
    const actual = res.tree ? res.tree.split('\n').length : 0;
    assert.equal(res.elementCount, actual,
      `预算 ${budget} 时 elementCount(${res.elementCount}) 应等于实际行数(${actual})`);
    assert.ok(res.tree.length <= budget, `预算 ${budget} 时输出长度应 ≤ 预算`);
  }
});

test('无换行的单行超长时清空并标记截断（lastIndexOf 返回 -1 的边界）', () => {
  // 一个 text 极长、无法在行边界切开的元素：旧实现 slice(0, -1) 会误删末字符
  const huge = new MockElement('button', { text: 'x'.repeat(300) });
  const { tree } = fresh([huge]);
  const res = tree.generate('all', 15, 50);
  assert.ok(res.tree.length <= 50, '输出不应超过预算');
  assert.equal(res.truncated, true, '无法容纳时应标记截断');
  assert.equal(res.elementCount, res.tree ? res.tree.split('\n').length : 0);
});

test('refId 子树生成：元素不存在时返回错误行而非崩溃', () => {
  const { tree } = fresh([new MockElement('button', { text: 'ok' })]);
  const res = tree.generate('all', 15, 50000, 'ref_404');
  assert.match(res.tree, /\[Error\] Element not found/);
  assert.equal(res.elementCount, 0);
});

// ── 坐标 ──────────────────────────────────────────────────────────────────────

test('getElementCoordinates 返回中心点整数坐标；零尺寸返回 null', () => {
  const btn = new MockElement('button', { text: 'x', rect: { left: 10, top: 20, width: 100, height: 40 } });
  const { tree } = fresh([btn]);
  tree.generate();
  assert.deepEqual(tree.getElementCoordinates('ref_1'), { x: 60, y: 40 });
  assert.equal(tree.getElementCoordinates('ref_404'), null);

  const zero = new MockElement('button', { text: 'y', rect: HIDDEN });
  const t2 = fresh([zero]).tree;
  t2.generate();
  // 零尺寸元素不进树、拿不到 ref；直接给一个不存在的 ref 应返回 null
  assert.equal(t2.getElementCoordinates('ref_1'), null);
});

// ── Unicode 与零宽字符（C1/C2，经 __textUtils）────────────────────────────────

test('零宽字符被剔除：防复制站点的可视文本不再带隐形字符', () => {
  // 公众号/防复制站点在每个字之间插零宽空格，肉眼是「立即购买」，DOM 里是带 200B 的串
  const btn = new MockElement('button', { text: '立\u200B即\u200C购\u200D买\uFEFF' });
  const { tree } = fresh([btn]);
  const out = tree.generate().tree;
  assert.equal(out, '[ref_1] button "立即购买"');
  assert.ok(!out.includes('\u200B') && !out.includes('\uFEFF'), '零宽字符不应进输出');
});

test('私用区图标字形（iconfont）被剔除', () => {
  const btn = new MockElement('button', { text: '\uE001搜索\uE002' });
  const { tree } = fresh([btn]);
  assert.equal(tree.generate().tree, '[ref_1] button "搜索"');
});

test('输出恒为 well-formed：孤立代理被修掉而非直接进 JSON', () => {
  const btn = new MockElement('button', { text: '确定\uD800按钮' });
  const { tree } = fresh([btn]);
  const out = tree.generate().tree;
  assert.equal(out, out.toWellFormed(), '输出必须 well-formed，否则 relay 侧序列化会失败');
  assert.ok(!out.includes('\uD800'), '孤立高代理不应原样保留');
});

test('emoji 落在截断点时不被劈成半个代理对', () => {
  // 120 上限：前面 119 个汉字 + emoji，emoji 的高代理正好落在第 120 个 code unit
  const btn = new MockElement('button', { text: '汉'.repeat(119) + '😀尾部' });
  const { tree } = fresh([btn]);
  const out = tree.generate().tree;
  const quoted = out.slice(out.indexOf('"') + 1, out.lastIndexOf('"'));
  assert.equal(quoted, quoted.toWellFormed(), '截断后的文本仍须 well-formed');
  assert.ok(!/[\uD800-\uDBFF]$/.test(quoted), '末尾不应留下半个高代理');
});

test('__textUtils 缺失时降级分支仍可用（只折叠空白，不崩）', () => {
  const btn = new MockElement('button', { text: '  多个   空白  ' });
  const { tree } = fresh([btn], { withTextUtils: false });
  const out = tree.generate().tree;
  assert.equal(out, '[ref_1] button "多个 空白"');
});

test('全角空格被折叠（\\s 覆盖 U+3000）', () => {
  const btn = new MockElement('button', { text: '中\u3000文' });
  const { tree } = fresh([btn]);
  assert.equal(tree.generate().tree, '[ref_1] button "中 文"');
});

// ── 快照降噪（S2，移植 playwright Distiller 三条无损规则）──────────────────────

test('Rule 3/6：纯文本容器的文本上提，子 span 不再单独成行', () => {
  // <div role="button"><span>提交订单</span></div>：旧实现输出两行
  // （空名 button + span），模型看到两个候选；降噪后合并为一行，ref 仍指向容器
  const inner = new MockElement('span', { text: '提交订单' });
  const btn = new MockElement('div', { attrs: { role: 'button' } }).add(inner);
  const { tree } = fresh([btn]);
  const out = tree.generate().tree;
  assert.equal(out, '[ref_1] button "提交订单"');
  assert.equal(out.split('\n').length, 1, '应合并为一行');
  assert.ok(!out.includes('span'), '被吸收的子元素不应出现');
});

test('降噪必须保留可交互后代：绝不因上提文本而藏掉可操作目标', () => {
  // 这是降噪的唯一危险点：容器内有可交互元素时不能吸收整棵子树
  const link = new MockElement('a', { text: '去支付' });
  const wrap = new MockElement('div', { attrs: { role: 'group' } }).add(link);
  const { tree } = fresh([wrap]);
  const out = tree.generate().tree;
  assert.ok(out.includes('group'), '容器本身应输出');
  assert.ok(out.includes('去支付'), '内部链接必须仍在树里（否则模型无法操作）');
  assert.ok(out.includes('link'), '链接的 role 应保留');
});

test('Rule 5：唯一子元素文本与父名完全相同时不重复输出', () => {
  const inner = new MockElement('span', { text: '库存状态' });
  const group = new MockElement('div', { attrs: { role: 'group' }, text: '库存状态' }).add(inner);
  const { tree } = fresh([group]);
  const out = tree.generate().tree;
  assert.equal((out.match(/库存状态/g) || []).length, 1, '同一文本只出现一次');
  assert.equal(out, '[ref_1] group "库存状态"');
});

test('Rule 5 只在子元素文本完全一致时生效（部分重叠要各自输出）', () => {
  const inner = new MockElement('span', { text: '库存状态 - 缺货' });
  const group = new MockElement('div', { attrs: { role: 'group' }, text: '库存状态' }).add(inner);
  const { tree } = fresh([group]);
  const out = tree.generate().tree;
  assert.ok(out.includes('缺货'), '子元素的额外信息不能被吞掉');
});

test('降噪不改变 ref 可用性：被吸收的元素仍能分配 ref 供 find→click', () => {
  const inner = new MockElement('span', { text: '提交订单' });
  const btn = new MockElement('div', { attrs: { role: 'button' } }).add(inner);
  const { tree } = fresh([btn]);
  tree.generate();
  // 容器 ref 可用
  assert.equal(tree.getElementByRef('ref_1'), btn);
});

test('降噪对中文长文本同样生效且不劈代理对', () => {
  const inner = new MockElement('span', { text: '立即购买😀限时优惠' });
  const btn = new MockElement('div', { attrs: { role: 'link' } }).add(inner);
  const { tree } = fresh([btn]);
  const out = tree.generate().tree;
  assert.equal(out, '[ref_1] link "立即购买😀限时优惠"');
  assert.equal(out, out.toWellFormed());
});

test('无文本且无子元素的容器行为不变（降噪不制造空行）', () => {
  const empty = new MockElement('div', { attrs: { role: 'group' } });
  const btn = new MockElement('button', { text: 'ok' });
  const { tree } = fresh([empty, btn]);
  const out = tree.generate().tree;
  assert.equal(out, '[ref_1] group\n[ref_2] button "ok"');
});

// ── ref 失效原因（S1）──────────────────────────────────────────────────────────

test('explainRefFailure：有效 ref 返回 null', () => {
  const btn = new MockElement('button', { text: 'ok' });
  const { tree } = fresh([btn]);
  tree.generate();
  assert.equal(tree.explainRefFailure('ref_1'), null, '有效 ref 不应报失效原因');
});

test('explainRefFailure：从未分配的 ref 报 never-assigned', () => {
  const { tree } = fresh([new MockElement('button', { text: 'ok' })]);
  tree.generate();
  assert.equal(tree.explainRefFailure('ref_999'), 'never-assigned',
    '跨导航后旧快照的 ref 属此类——模型应重读快照');
});

test('explainRefFailure：元素脱离文档后报 detached', () => {
  const btn = new MockElement('button', { text: 'ok', rect: { left: 0, top: 0, width: 10, height: 10 } });
  const { tree } = fresh([btn]);
  tree.generate();
  assert.equal(tree.explainRefFailure('ref_1'), null);
  // 模拟导航/组件卸载：元素仍在内存但已不在文档里
  btn.isConnected = false;
  assert.equal(tree.explainRefFailure('ref_1'), 'detached');
  // 再取元素应返回 null（顺带清理无效 ref）
  assert.equal(tree.getElementByRef('ref_1'), null);
});

test('explainRefFailure 与 getElementByRef 判定一致：均不以已脱离元素为有效', () => {
  const btn = new MockElement('button', { text: 'ok', rect: { left: 0, top: 0, width: 10, height: 10 } });
  const { tree } = fresh([btn]);
  tree.generate();
  btn.isConnected = false;
  // 两者不能一个说无效一个说有效，否则错误文案与实际行为矛盾
  assert.equal(tree.getElementByRef('ref_1'), null);
  assert.notEqual(tree.explainRefFailure('ref_1'), null);
});


// ── 复合控件值域内联（S17）────────────────────────────────────────────────────

test('S17：select 内联选项数与前几项', () => {
  const sel = new MockElement('select', { attrs: { 'aria-label': '城市' } });
  sel.options = [
    { value: 'bj', text: '北京' }, { value: 'sh', text: '上海' },
    { value: 'gz', text: '广州' }, { value: 'sz', text: '深圳' },
    { value: 'hz', text: '杭州' },
  ];
  const { tree } = fresh([sel]);
  const out = tree.generate().tree;
  assert.match(out, /options=5 \[北京, 上海, 广州, 深圳, …\]/,
    '应内联选项总数与前 4 项（第 5 项用 … 省略）');
});

test('S17：选项不超预览数时不加省略号', () => {
  const sel = new MockElement('select', { attrs: { 'aria-label': '性别' } });
  sel.options = [{ value: 'm', text: '男' }, { value: 'f', text: '女' }];
  const { tree } = fresh([sel]);
  assert.match(tree.generate().tree, /options=2 \[男, 女\]/);
});

test('S17：range/number 内联 min/max/step', () => {
  const range = new MockElement('input', { type: 'range' });
  range.min = '0'; range.max = '100'; range.step = '5'; range.value = '20';
  const { tree } = fresh([range]);
  const out = tree.generate().tree;
  assert.match(out, /min=0 max=100 step=5/, '应内联值域');
  assert.match(out, /value="20"/, '当前值仍输出');
});

test('S17：普通文本输入框不输出值域（避免每行变长）', () => {
  const txt = new MockElement('input', { type: 'text', attrs: { placeholder: '用户名' } });
  const { tree } = fresh([txt]);
  const out = tree.generate().tree;
  assert.ok(!out.includes('min=') && !out.includes('options='));
});

// ── 新元素标记（S18）──────────────────────────────────────────────────────────

test('S18：首轮不标新元素，第二轮标出新增元素', () => {
  const a = new MockElement('button', { text: '固定的' });
  const body = new MockElement('body');
  body.add(a);
  const { tree } = loadTree({ body });

  const first = tree.generate();
  assert.ok(!first.tree.includes('*'), '首轮没有对比基准，不标');
  assert.equal(first.newElements, 0);

  // 动态出现一个新元素（Toast / 弹层 / 列表项）
  const b = new MockElement('button', { text: '新出现的' });
  body.add(b);
  const second = tree.generate();
  assert.match(second.tree, /\* \[ref_2\] button "新出现的"/, '新元素应带 * 前缀');
  assert.ok(!/\* \[ref_1\]/.test(second.tree), '老元素不应被标记');
  assert.equal(second.newElements, 1);
});

test('S18：第三轮不再重复标记（已是基准的一部分）', () => {
  const body = new MockElement('body');
  const a = new MockElement('button', { text: 'a' });
  body.add(a);
  const { tree } = loadTree({ body });
  tree.generate();
  const b = new MockElement('button', { text: 'b' });
  body.add(b);
  assert.equal(tree.generate().newElements, 1);
  const third = tree.generate();
  assert.equal(third.newElements, 0, '第三轮 b 已在基准里，不应再标');
  assert.ok(!third.tree.includes('*'));
});

test('S18：* 标记不破坏子 frame 的 ref 前缀（prefixTreeRefs 联动）', () => {
  const tree = '* [ref_1] button "新的"\n  [ref_2] textbox "x"';
  const out = prefixTreeRefs(tree, 3);
  assert.match(out, /\* \[f3\.ref_1\] button "新的"/, '带标记的行也要加前缀');
  assert.match(out, /\[f3\.ref_2\] textbox "x"/, '普通行照常加前缀');
});

test('R3: type=text 的秘密字段（ticket/pinCode/authCode）read_page 也只报告有值', () => {
  for (const name of ['ticket', 'pinCode', 'authCode', 'smsCode']) {
    const el = new MockElement('input', { type: 'text', attrs: { name, 'aria-label': name } });
    el.value = `${name}-SECRET-VALUE`;
    const { tree } = fresh([el]);
    const out = tree.generate().tree;
    assert.ok(!out.includes(`${name}-SECRET-VALUE`), `${name} 明文不应进 read_page`);
    assert.match(out, /value="••••"/);
  }
});

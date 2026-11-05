// content-scripts/page-bridge.js 的测试：node --test 环境，mock 最小 DOM。
// 这是产品第一入口（get_page_text / find）的页面侧实现，此前 npm test 中零覆盖。
// 重点验证：S5 续读游标、C5 段落结构保留、C1 码点安全截断、C2 零宽字符归一后的 find 命中、
// 以及 M8 的「tree 缺失时返回空数组而非不可解析的假 ref」。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'content-scripts');
const SRC = readFileSync(path.join(DIR, 'page-bridge.js'), 'utf8');
const TEXT_UTILS_SRC = readFileSync(path.join(DIR, 'text-utils.js'), 'utf8');

// ── 最小 DOM mock ─────────────────────────────────────────────────────────────

class MockElement {
  constructor(tag, { attrs = {}, text = '', rect = null } = {}) {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this._attrs = attrs;
    this._text = text;
    this.children = [];
    this._rect = rect;
  }
  get innerText() {
    const kids = this.children.map((c) => c.innerText).filter(Boolean);
    return [this._text, ...kids].filter(Boolean).join(' ');
  }
  get textContent() { return this.innerText; }
  getAttribute(n) { return Object.prototype.hasOwnProperty.call(this._attrs, n) ? this._attrs[n] : null; }
  getBoundingClientRect() {
    return this._rect ?? { left: 0, top: 0, width: 100, height: 20 };
  }
  add(...kids) { for (const k of kids) this.children.push(k); return this; }
  querySelectorAll(sel) {
    const out = [];
    const matchTag = (el) => {
      const t = el.tagName.toLowerCase();
      return sel.split(',').map((s) => s.trim()).some((s) => {
        if (s.startsWith('[')) {
          const name = s.slice(1, -1).split('=')[0].replace(']', '');
          return el.getAttribute(name) != null;
        }
        return t === s;
      });
    };
    const walk = (e) => { for (const c of e.children) { if (matchTag(c)) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
}

function loadBridge({ body, tree = true } = {}) {
  const root = body ?? new MockElement('body');
  const doc = {
    body: root,
    documentElement: new MockElement('html'),
    title: '测试页面',
    // searchElements 从 document 起遍历（collect(document, 0) 会调 root.querySelectorAll）
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    // getPageText 用 document.querySelector 找正文容器；需能命中根的子元素
    querySelector: (sel) => root.querySelector(sel),
  };
  const sandbox = {};
  // eslint-disable-next-line no-new-func
  new Function('globalThis', TEXT_UTILS_SRC)(sandbox);
  if (tree) {
    sandbox.__accessibilityTree = {
      // 稳定 ref：同一元素复用同一个编号
      _map: new Map(),
      _n: 0,
      getOrAssignRef(el) {
        if (!this._map.has(el)) this._map.set(el, `ref_${++this._n}`);
        return this._map.get(el);
      },
    };
  }
  const location = { href: 'https://example.com/page' };
  const getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
  // eslint-disable-next-line no-new-func
  const factory = new Function(
    'globalThis', 'document', 'location', 'getComputedStyle',
    SRC + '\n;return globalThis.__pageBridge;',
  );
  return factory(sandbox, doc, location, getComputedStyle);
}

// ── S5：续读游标 ──────────────────────────────────────────────────────────────

test('getPageText：未超限时不返回游标，并报告总长', () => {
  const body = new MockElement('body', { text: '短正文'.repeat(10) });
  const bridge = loadBridge({ body });
  const res = bridge.getPageText(50000);
  assert.equal(res.next_start_char, null, '读完时游标为 null');
  assert.equal(res.totalChars, res.content.length);
});

test('getPageText：超限时返回 next_start_char，且续读能拼回原文', () => {
  const full = Array.from({ length: 100 }, (_, i) => `第${i}段内容`).join('\n');
  const body = new MockElement('body', { text: full });
  const bridge = loadBridge({ body });

  const first = bridge.getPageText(50);
  assert.ok(first.next_start_char > 0, '应给出续读位置');
  assert.equal(first.content.length, 50);
  assert.ok(first.totalChars > 50);

  // 按游标继续读完，逐段拼接应等于原文（不丢不重）
  let collected = first.content;
  let cursor = first.next_start_char;
  let guard = 0;
  while (cursor != null && guard++ < 200) {
    const next = bridge.getPageText(50, cursor);
    collected += next.content;
    cursor = next.next_start_char;
  }
  assert.equal(collected, bridge.getPageText(1e9).content, '分段拼回应等于一次性读完的内容');
});

test('getPageText：startFrom 越界被钳到末尾，返回空正文且无游标', () => {
  const body = new MockElement('body', { text: '简短正文' });
  const bridge = loadBridge({ body });
  const res = bridge.getPageText(100, 99999);
  assert.equal(res.content, '');
  assert.equal(res.next_start_char, null);
});

test('getPageText：窗口末尾落在 emoji 代理对中间时不劈开', () => {
  const body = new MockElement('body', { text: 'aa😀bb😀cc' });
  const bridge = loadBridge({ body });
  for (let n = 1; n <= 12; n++) {
    const res = bridge.getPageText(n);
    assert.equal(res.content, res.content.toWellFormed(), `窗口 ${n} 应 well-formed`);
  }
});

// ── C5：段落结构保留 ──────────────────────────────────────────────────────────

test('getPageText 保留段落换行（中文正文分段全靠 \\n）', () => {
  const body = new MockElement('body');
  // 候选容器要求正文 > 200 字符才算数（源码设计：太短的容器不当作正文），
  // 所以每段都写足长度，同时验证真实的分段行为
  const para = (n) => `第${n}段：${'这是一段较长的中文正文内容，用于验证段落结构是否被正确保留。'.repeat(4)}`;
  const article = new MockElement('article', {
    text: `${para(1)}\n\n${para(2)}\n\n\n${para(3)}`,
  });
  body.add(article);
  const bridge = loadBridge({ body });
  const res = bridge.getPageText(50000);
  assert.ok(res.content.includes('\n'), '段落换行必须保留（旧实现折叠成单空格）');
  assert.equal(res.content.split('\n\n').length, 3, '三段正文，连续空行压到一个');
  assert.ok(!res.content.includes('\n\n\n'), '不应有三连换行');
  assert.equal(res.sourceElement, 'article', '应从 article 取正文而非 body');
});

test('getPageText 折叠行内空白但不动换行', () => {
  const body = new MockElement('body');
  const article = new MockElement('article', { text: '甲   乙\t丙\n丁  戊' });
  body.add(article);
  const bridge = loadBridge({ body });
  const res = bridge.getPageText(50000);
  assert.equal(res.content, '甲 乙 丙\n丁 戊');
});

// ── C2：零宽字符归一（find 假阴性）─────────────────────────────────────────────

test('searchElements：页面文本含零宽字符时仍能命中（旧实现假阴性）', () => {
  // 防复制站点在每个字之间插零宽空格；模型看到的可视文本是「立即购买」
  const btn = new MockElement('button', { text: '立\u200B即\u200C购\u200D买' });
  const body = new MockElement('body').add(btn);
  const bridge = loadBridge({ body });
  const results = bridge.searchElements('立即购买', 10);
  assert.equal(results.length, 1, '归一后应命中');
  assert.equal(results[0].text, '立即购买', '返回的文本也应已归一');
});

test('searchElements：中文查询无需分词，整串子串命中', () => {
  const link = new MockElement('a', { text: '确认收货并评价' });
  const body = new MockElement('body').add(link);
  const bridge = loadBridge({ body });
  assert.equal(bridge.searchElements('确认收货', 10).length, 1);
});

test('searchElements：归一同时折叠全角空格', () => {
  const btn = new MockElement('button', { text: '提\u3000交' });
  const body = new MockElement('body').add(btn);
  const bridge = loadBridge({ body });
  assert.equal(bridge.searchElements('提 交', 10).length, 1, '全角空格归一后应命中半角查询');
});

// ── M8：tree 缺失时不返回不可解析的假 ref ─────────────────────────────────────

test('searchElements：accessibility tree 缺失时返回空数组（不造 search_N 假 ref）', () => {
  const btn = new MockElement('button', { text: '提交' });
  const body = new MockElement('body').add(btn);
  const bridge = loadBridge({ body, tree: false });
  const results = bridge.searchElements('提交', 10);
  // 契约必须是数组：searchAllFrames/mergeFindResults 按数组消费
  assert.ok(Array.isArray(results), '必须返回数组而非对象');
  assert.equal(results.length, 0, '无 tree 时不应返回无法点击的假 ref');
});

test('searchElements：返回的 ref 是 ref_N 形态，可被 parseRef 解析', () => {
  const btn = new MockElement('button', { text: '删除' });
  const body = new MockElement('body').add(btn);
  const bridge = loadBridge({ body });
  const results = bridge.searchElements('删除', 10);
  assert.equal(results.length, 1);
  assert.match(results[0].ref, /^ref_\d+$/, `ref 必须是 ref_N 形态，实际 ${results[0].ref}`);
});

test('searchElements：多次搜索同一元素复用同一 ref（find→click 链路）', () => {
  const btn = new MockElement('button', { text: '保存' });
  const body = new MockElement('body').add(btn);
  const bridge = loadBridge({ body });
  const a = bridge.searchElements('保存', 10)[0].ref;
  const b = bridge.searchElements('保', 10)[0].ref;
  assert.equal(a, b, '同一元素应复用同一 ref');
});

test('searchElements：不可见元素被过滤', () => {
  const hidden = new MockElement('button', { text: '隐藏按钮', rect: { left: 0, top: 0, width: 0, height: 0 } });
  const visible = new MockElement('button', { text: '可见按钮' });
  const body = new MockElement('body').add(hidden, visible);
  const bridge = loadBridge({ body });
  const results = bridge.searchElements('按钮', 10);
  assert.equal(results.length, 1);
  assert.equal(results[0].text, '可见按钮');
});

test('searchElements：空查询返回空数组', () => {
  const bridge = loadBridge({ body: new MockElement('body') });
  assert.deepEqual(bridge.searchElements('', 10), []);
  assert.deepEqual(bridge.searchElements(null, 10), []);
});
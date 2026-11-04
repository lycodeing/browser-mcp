// lib/text.js 的测试：Unicode 健壮性（C1）与零宽字符归一化（C2）的核心逻辑。
// 这三家头部同类产品都栽过孤立代理（playwright-mcp #1447、chrome-devtools-mcp #3215、
// Stagehand #2345），中文页面还会遇到零宽字符导致的 find 假阴性——这里逐条锁住。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wellFormed, safeSlice, normText, clipText, clipUrl } from '../lib/text.js';

// 构造工具：把码点转成 UTF-16 字符串
const cp = (...points) => String.fromCodePoint(...points);
const isWellFormed = (s) => s === s.toWellFormed();

// ── wellFormed：孤立代理 ──────────────────────────────────────────────────────

test('wellFormed 替换孤立高代理与低代理为 U+FFFD', () => {
  const loneHigh = 'a\uD800b';
  const loneLow = 'a\uDC00b';
  assert.equal(isWellFormed(wellFormed(loneHigh)), true);
  assert.equal(isWellFormed(wellFormed(loneLow)), true);
  assert.equal(wellFormed(loneHigh), 'a\uFFFDb');
});

test('wellFormed 不破坏合法代理对（emoji、CJK 扩展 B）', () => {
  const emoji = '😀';
  const cjkExtB = '𠀀'; // U+20000，CJK 扩展 B 区
  assert.equal(wellFormed(emoji), emoji);
  assert.equal(wellFormed(cjkExtB), cjkExtB);
  assert.equal(wellFormed('中文😀𠀀正常'), '中文😀𠀀正常');
});

test('wellFormed 非字符串输入返回空串而非抛错', () => {
  assert.equal(wellFormed(null), '');
  assert.equal(wellFormed(undefined), '');
  assert.equal(wellFormed(123), '');
  assert.equal(wellFormed({}), '');
});

// ── safeSlice：码点安全截断 ───────────────────────────────────────────────────

test('safeSlice 不劈开代理对：截断点落在 emoji 中间时回退一位', () => {
  const s = 'x😀y'; // x, [D83D DE00], y → 4 code units
  assert.equal(s.length, 4);
  // 截到 2：末尾是高代理，必须回退到 1，否则留下半个 emoji
  const out = safeSlice(s, 2);
  assert.equal(out, 'x');
  assert.equal(isWellFormed(out), true);
  // 截到 3：完整包含 emoji
  assert.equal(safeSlice(s, 3), 'x😀');
});

test('safeSlice 汉字在 BMP 内不受影响（1 汉字 = 1 code unit）', () => {
  assert.equal(safeSlice('中文测试', 2), '中文');
  assert.equal(safeSlice('中文测试', 10), '中文测试', '上限超过长度时原样返回');
});

test('safeSlice 输出恒为 well-formed（孤立代理先被修掉再截）', () => {
  const dirty = '中\uD800文😀测试';
  for (let n = 0; n <= dirty.length + 2; n++) {
    assert.equal(isWellFormed(safeSlice(dirty, n)), true, `n=${n} 时输出应 well-formed`);
  }
});

test('safeSlice 边界：0/负数/NaN 返回空串', () => {
  assert.equal(safeSlice('abc', 0), '');
  assert.equal(safeSlice('abc', -5), '');
  assert.equal(safeSlice('abc', NaN), '');
  assert.equal(safeSlice('abc', Infinity), 'abc');
});

// ── normText：零宽字符与 PUA（C2）────────────────────────────────────────────

test('normText 剔除零宽空格/连接符/ZWNBSP（公众号、防复制站点高频）', () => {
  // 防复制站点常在每个字之间插零宽字符，肉眼看不出但 includes 匹配会失败
  const dirty = '立\u200B即\u200C购\u200D买\uFEFF';
  assert.equal(normText(dirty), '立即购买');
  assert.equal(normText('登录\u2060按钮'), '登录按钮');
});

test('normText 剔除私用区图标字形（iconfont 类噪声）', () => {
  const withIcon = '\uE001搜索\uE002';
  assert.equal(normText(withIcon), '搜索');
  // PUA 范围边界：E000 与 F8FF 都剔，DFFF/F900 不动
  assert.equal(normText('\uE000\uF8FF字'), '字');
  assert.equal(normText('\uF900'), '\uF900', 'PUA 范围外保留');
});

test('normText 折叠空白含全角空格与 NBSP（中文排版高频）', () => {
  assert.equal(normText('中\u3000文'), '中 文', '全角空格 U+3000 → 半角');
  assert.equal(normText('中\u00A0文'), '中 文', 'NBSP → 半角');
  assert.equal(normText('  多个   空白\n换行\t制表  '), '多个 空白 换行 制表');
});

test('normText 归一后 find 的子串匹配不再假阴性', () => {
  // 模拟 find：页面文本含零宽字符，模型查询不含
  const pageText = normText('确\u200B定\u200B按\u200B钮');
  const query = '确定按钮';
  assert.ok(pageText.includes(query), '归一后应能命中（旧实现会假阴性）');
  assert.ok(!'确\u200B定\u200B按\u200B钮'.includes(query), '不归一时确实匹配不上（证明用例有效）');
});

test('normText 输出 well-formed（孤立代理被修掉）', () => {
  assert.equal(isWellFormed(normText('中\uD800文')), true);
});

// ── clipText：归一 + 截断组合 ─────────────────────────────────────────────────

test('clipText 先归一再截断，且不劈代理对', () => {
  // 归一：剔零宽 + 折叠空白 + trim → '立即购买'（4 字符），截 4 全保留
  assert.equal(clipText('  立\u200B即\u200B购\u200B买  ', 4), '立即购买');
  // 归一后 '立即 购买'（中间是真实空格，5 字符），截 4 得前 4 字符
  assert.equal(clipText('  立\u200B即\u200B  购买  ', 4), '立即 购');
  assert.equal(clipText('x😀y😀z', 3), 'x😀');
});

// ── clipUrl：避开百分号编码中间 ───────────────────────────────────────────────

test('clipUrl 不切断 %XX 编码（chrome-devtools-mcp #3340 同类问题）', () => {
  const url = 'https://a.com/%E4%B8%AD%E6%96%87/path';
  // 截断点正好落在 %E4 中间
  const out = clipUrl(url, 19);
  assert.ok(!out.endsWith('%'), `不应以半截 % 结尾: ${out}`);
  assert.ok(!/%[0-9A-Fa-f]$/.test(out), `不应以 %X 结尾: ${out}`);
});

test('clipUrl 中文路径按码点安全截断', () => {
  const url = 'https://例子.com/中文路径很长很长很长';
  for (let n = 5; n < url.length; n++) {
    assert.equal(isWellFormed(clipUrl(url, n)), true, `n=${n} 应 well-formed`);
  }
});

test('clipUrl 短 URL 原样返回', () => {
  assert.equal(clipUrl('https://a.com/x', 100), 'https://a.com/x');
});

test('clipUrl 非字符串兜底', () => {
  assert.equal(clipUrl(null, 10), '');
  assert.equal(clipUrl(undefined, 10), '');
});

// ── 码点计数与截断预算 ────────────────────────────────────────────────────────

test('safeSlice 的 max 语义是 code unit（与既有 maxChars 预算一致，1 汉字 ≈ 1）', () => {
  // read_page/get_page_text 的 maxChars 一直按 code unit 计，中文 1 字 ≈ 1 预算单位；
  // 若改按码点计会让中文页面预算语义突变，故保持 code unit 语义、只保证不劈代理对。
  assert.equal(safeSlice('中文', 1).length, 1);
  assert.equal(safeSlice('ab', 2).length, 2);
});

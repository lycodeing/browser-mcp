// extension-ws.js 的握手来源校验测试（B9）。
// WebSocket 握手不受同源策略约束：本机浏览器里的任意网页都能连 ws://127.0.0.1:16789
// 冒充扩展，接收 cookies/storage 明文并伪造结果。校验策略是"零误杀"——
// Origin 存在且不是 chrome-extension:// 才拒绝（恶意网页的 Origin 由浏览器强制写入、
// JS 无法删除或伪造，必然命中）；Origin 缺失默认放行（Chrome 对已授权 host 可能不发）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkOrigin } from '../src/extension-ws.js';

// 真实 Chrome 扩展 ID 是 32 个字符，取自公钥 SHA-256 前 128 位并把 0-f 映射为 a-p，
// 所以恒为 [a-p] 小写字母。校验用的 [a-z]{32} 是其超集，合法 ID 必然命中。
const VALID_EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const VALID_EXT_ID_LETTERS = 'chrome-extension://aaaabbbbccccddddeeeeffffgggghhhh';

test('合法的 chrome-extension:// Origin 放行', () => {
  assert.equal(checkOrigin(VALID_EXT_ORIGIN), null);
  assert.equal(checkOrigin(VALID_EXT_ID_LETTERS), null);
  assert.equal(checkOrigin('chrome-extension://ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP'), null, '大小写不敏感');
});

test('网页 Origin（http/https）被拒绝——这是要挡的 drive-by 攻击', () => {
  assert.match(checkOrigin('http://evil.com'), /rejected origin/);
  assert.match(checkOrigin('https://malicious.example'), /rejected origin/);
  assert.match(checkOrigin('http://127.0.0.1:8080'), /rejected origin/, '本机网页同样拒绝');
});

test('伪造/畸形的 chrome-extension 前缀被拒绝', () => {
  assert.match(checkOrigin('null'), /rejected origin/);
  assert.match(checkOrigin('chrome-extension://evil'), /rejected origin/, 'id 不足 32 位不算合法扩展');
  assert.match(checkOrigin('chrome-extension://'), /rejected origin/);
  assert.match(checkOrigin('chrome-extension://abcdefghijklmnopqrstuvwxyz012345'), /rejected origin/, 'id 超 32 位拒绝');
  assert.match(checkOrigin('moz-extension://abc'), /rejected origin/, '非 Chrome 扩展协议拒绝');
});

test('Origin 缺失默认放行（零误杀：不确定 Chrome 是否给扩展握手发 Origin）', () => {
  assert.equal(checkOrigin(undefined), null, 'undefined 放行');
  assert.equal(checkOrigin(''), null, '空串放行');
  assert.equal(checkOrigin(null), null, 'null 放行');
});

test('非字符串输入不抛异常', () => {
  assert.equal(checkOrigin(123), null);
  assert.equal(checkOrigin({}), null);
});

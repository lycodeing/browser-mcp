import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworkTool } from '../tools/network.js';
import { createNetworkStore } from '../lib/network.js';

const ok = content => ({ content });
const err = msg => ({ content: [{ type: 'text', text: `Error: ${msg}` }], isError: true });
const text = result => result.content.map(c => c.text || '').join('\n');

function setup({ evaluate = async () => ({ result: { value: { status: 200, body: '{"secretKey":"seed","ok":true}', headers: { 'content-type': 'application/json' } } } }) } = {}) {
  const store = createNetworkStore();
  const calls = [];
  const chrome = {
    tabs: { get: async () => ({ url: 'https://example.test/dashboard' }) },
    debugger: {
      async sendCommand(_target, method, params) {
        calls.push({ method, params });
        if (method === 'Network.getResponseBody') return { body: '{"retinfo":"success","secretKey":"response-seed"}', base64Encoded: false };
        if (method === 'Network.getRequestPostData') return { postData: 'userId=u&secretKey=request-seed' };
        if (method === 'Runtime.evaluate') return evaluate(params);
        return {};
      },
    },
  };
  const tools = createNetworkTool({
    chrome, ok, err, ensureCdp: async () => {}, tabBuf: () => ({ network: store }),
    sleep: async () => {},
  });
  return { store, tools, calls };
}

test('network_wait 等待目标请求完成并默认返回脱敏契约', async () => {
  const t = setup();
  const pending = t.tools.toolNetworkWait({ tabId: 1, urlPattern: '/api/create', method: 'POST', timeoutMs: 1000 });
  t.store.onRequest({ requestId: 'a', timestamp: 1, request: {
    url: 'https://example.test/api/create', method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cftk: 'csrf' },
    postData: 'secretKey=request-seed', hasPostData: true,
  } });
  t.store.onResponse({ requestId: 'a', response: { status: 200, mimeType: 'application/json' } });
  t.store.onFinished({ requestId: 'a', timestamp: 2 });
  const result = await pending;
  assert.ok(!result.isError, text(result));
  assert.match(text(result), /"secretKey": "<redacted>"/);
  assert.ok(!text(result).includes('request-seed'));
  assert.ok(!text(result).includes('response-seed'));
  assert.ok(!text(result).includes('csrf'));
});

test('network_wait 只看 sinceSeq 之后的请求', async () => {
  const t = setup();
  t.store.onRequest({ requestId: 'old', request: { url: 'https://example.test/api/create', method: 'POST' } });
  t.store.onFinished({ requestId: 'old' });
  const pending = t.tools.toolNetworkWait({ tabId: 1, urlPattern: '/api/create', sinceSeq: 1, timeoutMs: 30 });
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(text(result), /since #1/);
});

test('network_wait 多个匹配时不擅自选择请求', async () => {
  const t = setup();
  for (const id of ['a', 'b']) {
    t.store.onRequest({ requestId: id, request: { url: `https://example.test/api/${id}`, method: 'POST' } });
    t.store.onFinished({ requestId: id });
  }
  const result = await t.tools.toolNetworkWait({ tabId: 1, urlPattern: '/api/', timeoutMs: 1000 });
  assert.equal(result.isError, true);
  assert.match(text(result), /Multiple/);
  assert.match(text(result), /#1/);
  assert.match(text(result), /#2/);
});

test('network_contract 直接按序号输出结构化且脱敏的请求响应', async () => {
  const t = setup();
  t.store.onRequest({ requestId: 'a', request: { url: 'https://example.test/api', method: 'POST', hasPostData: true } });
  t.store.onResponse({ requestId: 'a', response: { status: 200 } });
  t.store.onFinished({ requestId: 'a' });
  const result = await t.tools.toolNetworkContract({ tabId: 1, seq: 1 });
  assert.ok(!result.isError);
  assert.match(text(result), /"secretKey": "<redacted>"/);
  assert.ok(!text(result).includes('request-seed'));
  assert.ok(!text(result).includes('response-seed'));
});

test('request_replay 默认 dry-run，不执行页面 fetch', async () => {
  const t = setup();
  t.store.onRequest({ requestId: 'a', request: { url: 'https://example.test/api', method: 'POST', postData: 'name=old', headers: { 'content-type': 'application/x-www-form-urlencoded' } } });
  const result = await t.tools.toolRequestReplay({ tabId: 1, seq: 1, overrides: { name: 'new' } });
  assert.ok(!result.isError, text(result));
  assert.match(text(result), /"dryRun": true/);
  assert.match(text(result), /"allowWrite": false/);
  assert.equal(t.calls.some(c => c.method === 'Runtime.evaluate'), false);
});

test('request_replay 写授权后在页面同源执行 fetch，响应仍脱敏', async () => {
  const t = setup();
  t.store.onRequest({ requestId: 'a', request: { url: 'https://example.test/api', method: 'POST', postData: 'name=old', headers: { 'content-type': 'application/x-www-form-urlencoded' } } });
  const result = await t.tools.toolRequestReplay({ tabId: 1, seq: 1, dryRun: false, allowWrite: true, overrides: { name: 'new' } });
  assert.ok(!result.isError, text(result));
  const evaluate = t.calls.find(c => c.method === 'Runtime.evaluate');
  assert.match(evaluate.params.expression, /name=new/);
  assert.ok(evaluate.params.expression.includes('include'));
  assert.match(text(result), /"secretKey": "<redacted>"/);
  assert.ok(!text(result).includes('seed'));
});

test('network_detail 默认正文脱敏，rawBody 才返回原文', async () => {
  const t = setup();
  t.store.onRequest({ requestId: 'a', request: { url: 'https://example.test/api', method: 'POST', postData: 'secretKey=request-seed' } });
  t.store.onFinished({ requestId: 'a' });
  const masked = await t.tools.toolNetworkDetail({ tabId: 1, seq: 1 });
  assert.ok(!text(masked).includes('request-seed'));
  assert.ok(!text(masked).includes('response-seed'));
  const raw = await t.tools.toolNetworkDetail({ tabId: 1, seq: 1, rawBody: true });
  assert.ok(text(raw).includes('request-seed'));
  assert.ok(text(raw).includes('response-seed'));
});

test('request_replay 未授权写入和跨源请求均被拦截且不执行 fetch', async () => {
  const t = setup();
  t.store.onRequest({ requestId: 'a', request: { url: 'https://other.test/api', method: 'DELETE' } });
  const result = await t.tools.toolRequestReplay({ tabId: 1, seq: 1, dryRun: false, allowWrite: true });
  assert.equal(result.isError, true);
  assert.match(text(result), /same-origin/);
  assert.equal(t.calls.some(c => c.method === 'Runtime.evaluate'), false);
});

test('I2: 目标请求完成后被大量 pending 匹配包围，network_wait 仍命中', async () => {
  const t = setup();
  t.store.onRequest({ requestId: 'done', request: { url: 'https://example.test/api/target', method: 'POST' } });
  t.store.onFinished({ requestId: 'done' });
  for (let i = 0; i < 150; i++) {
    t.store.onRequest({ requestId: `p${i}`, request: { url: 'https://example.test/api/target', method: 'POST' } });
  }
  const result = await t.tools.toolNetworkWait({ tabId: 1, urlPattern: '/api/target', timeoutMs: 1000 });
  assert.ok(!result.isError, text(result));
  assert.match(text(result), /"seq": 1/);
});

test('C3: 重放执行时不发送认证类头，dry-run 明示 maskedHeadersSent', async () => {
  const t = setup();
  t.store.onRequest({ requestId: 'a', request: {
    url: 'https://example.test/api', method: 'POST', postData: 'name=old',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-api-key': 'KEY', cftk: 'CSRF' },
  } });
  const preview = await t.tools.toolRequestReplay({ tabId: 1, seq: 1 });
  assert.match(text(preview), /"maskedHeadersSent"/);
  assert.ok(!text(preview).includes('KEY'));
  const executed = await t.tools.toolRequestReplay({ tabId: 1, seq: 1, dryRun: false, allowWrite: true });
  assert.ok(!executed.isError, text(executed));
  const evaluate = t.calls.find(c => c.method === 'Runtime.evaluate');
  assert.ok(!evaluate.params.expression.includes('x-api-key'));
  assert.ok(!evaluate.params.expression.includes('cftk'));
});

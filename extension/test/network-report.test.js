import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworkReport } from '../tools/network-report.js';
import { createNetworkStore } from '../lib/network.js';

test('录制网络报告读取已完成请求并生成步骤关联', async () => {
  const store = createNetworkStore();
  store.onRequest({ requestId: 'a', request: { url: 'https://example.test/api', method: 'POST', postData: 'secretKey=seed' } }, 1500);
  store.onResponse({ requestId: 'a', response: { status: 200 } });
  store.onFinished({ requestId: 'a' });
  const report = await createNetworkReport({
    store,
    getBodies: async () => ({ requestBody: 'secretKey=seed', responseBody: '{"ok":true}' }),
    steps: [{ tool: 'click', note: '下一步', ts: 1000 }], recordedAt: '2026-11-30T00:00:00.000Z',
    waitForIdle: async () => {},
  });
  assert.equal(report.steps[0].requests.length, 1);
  assert.ok(!report.markdown.includes('seed'));
});

test('超过 100 个请求保留最新 100 条并明确报告截断', async () => {
  const store = createNetworkStore();
  for (let i = 0; i < 105; i++) {
    store.onRequest({ requestId: String(i), request: { url: `https://example.test/${i}`, method: 'GET' } });
    store.onFinished({ requestId: String(i) });
  }
  const report = await createNetworkReport({
    store, getBodies: async () => ({ requestBody: '', responseBody: '' }),
    steps: [], recordedAt: '2026-11-30T00:00:00.000Z', waitForIdle: async () => {},
  });
  assert.equal(report.unassigned.length, 100);
  assert.match(report.markdown, /100 requests/);
});

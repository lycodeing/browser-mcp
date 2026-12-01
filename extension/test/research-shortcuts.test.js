import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  redactText, buildContract, buildResearchReport, buildReplayPlan,
  createNetworkStore,
} from '../lib/network.js';

test('网络查询支持 sinceSeq，旧请求不会再次命中', () => {
  const store = createNetworkStore();
  store.onRequest({ requestId: 'a', request: { url: 'https://example.test/api', method: 'POST' } });
  store.onFinished({ requestId: 'a' });
  store.onRequest({ requestId: 'b', request: { url: 'https://example.test/api', method: 'POST' } });
  store.onFinished({ requestId: 'b' });
  assert.deepEqual(store.query({ sinceSeq: 1 }).items.map(e => e.seq), [2]);
  assert.deepEqual(store.query({ sinceSeq: 2 }).items, []);
});

test('契约默认遮蔽认证头、MFA 种子与表单验证码，同时保留字段结构', () => {
  const entry = {
    seq: 7, method: 'POST', url: 'https://example.test/iam/create', status: 200,
    requestHeaders: { 'content-type': 'application/x-www-form-urlencoded', cftk: 'csrf-secret', accept: '*/*' },
    responseHeaders: { 'content-type': 'application/json' },
  };
  const contract = buildContract(entry, {
    requestBody: 'userId=user-1&secretKey=BASE32SECRET&firstRegCode=123456&note=hello',
    responseBody: '{"retinfo":"success","secretKey":"BASE32SECRET","nested":{"mfaCode":"654321","name":"demo"}}',
  });
  const text = JSON.stringify(contract);
  assert.equal(contract.request.params.userId, 'user-1');
  assert.equal(contract.request.params.secretKey, '<redacted>');
  assert.equal(contract.request.headers.cftk, '<redacted>');
  assert.equal(contract.request.headers.accept, '*/*');
  assert.equal(contract.response.body.secretKey, '<redacted>');
  assert.equal(contract.response.body.nested.mfaCode, '<redacted>');
  assert.equal(contract.response.body.nested.name, 'demo');
  for (const secret of ['csrf-secret', 'BASE32SECRET', '123456', '654321']) {
    assert.ok(!text.includes(secret), `秘密不应泄漏: ${secret}`);
  }
});

test('普通字段的字符串值内嵌秘密参数时也递归脱敏', () => {
  const contract = buildContract({ seq: 1, method: 'POST', url: 'https://example.test/' }, {
    responseBody: '{"received":"userId=u&secretKey=LEAKME&name=device","nested":{"text":"{\\"token\\":\\"NESTEDSECRET\\"}"}}',
  });
  const text = JSON.stringify(contract);
  assert.ok(!text.includes('LEAKME'));
  assert.ok(!text.includes('NESTEDSECRET'));
  assert.ok(text.includes('userId=u'));
});

test('契约处理 JSON 数组、重复表单键及无法解析的正文', () => {
  const entry = { seq: 1, method: 'POST', url: 'https://example.test/a?x=1', requestHeaders: {} };
  const contract = buildContract(entry, {
    requestBody: 'tag=a&tag=b',
    responseBody: '{"items":[{"password":"p"}]}',
  });
  assert.deepEqual(contract.request.params.tag, ['a', 'b']);
  assert.equal(contract.response.body.items[0].password, '<redacted>');
  const raw = buildContract(entry, { responseBody: 'plain response' });
  assert.equal(raw.response.body.text, 'plain response');
});

test('redactText 对敏感参数和 JSON 字段递归脱敏，普通文本保持可读', () => {
  const input = 'userId=u&access_token=abc&password=pword&next=ok {"apiKey":"xyz","name":"alice"}';
  const output = redactText(input);
  assert.ok(output.includes('userId=u'));
  assert.ok(output.includes('next=ok'));
  assert.ok(output.includes('alice'));
  for (const secret of ['abc', 'pword', 'xyz']) assert.ok(!output.includes(secret));
});

test('调研报告按时间把接口关联到最近操作，且不输出秘密值', () => {
  const report = buildResearchReport({
    recordedAt: '2026-11-30T00:00:00.000Z',
    steps: [
      { tool: 'click', note: '点击下一步', ts: 1000 },
      { tool: 'form_input', note: '输入设备名', ts: 2000 },
    ],
    requests: [{
      seq: 9, method: 'POST', url: 'https://example.test/iam/create', status: 200, startedAt: 1500,
      contract: buildContract({ seq: 9, method: 'POST', url: 'https://example.test/iam/create', status: 200 }, {
        requestBody: 'secretKey=secret-value', responseBody: '{"retinfo":"success"}',
      }),
    }],
  });
  assert.equal(report.steps[0].requests.length, 1);
  assert.equal(report.steps[1].requests.length, 0);
  assert.match(report.markdown, /点击下一步/);
  assert.match(report.markdown, /POST/);
  assert.ok(!report.markdown.includes('secret-value'));
});

test('重放计划默认 dry-run，只读请求不需要写授权', () => {
  const plan = buildReplayPlan({
    entry: { method: 'GET', url: 'https://example.test/api', requestHeaders: { cookie: 'a=b' } },
    pageUrl: 'https://example.test/dashboard',
  });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.allowWrite, false);
  assert.equal(plan.headers, undefined);
  assert.equal(plan.body, undefined);
  assert.equal(plan.preview.request.headers.cookie, '<redacted>');
});

test('重放计划拒绝跨源 URL 和未授权写请求', () => {
  assert.throws(() => buildReplayPlan({
    entry: { method: 'GET', url: 'https://other.test/api' }, pageUrl: 'https://example.test/',
  }), /same-origin/);
  assert.throws(() => buildReplayPlan({
    entry: { method: 'POST', url: 'https://example.test/api' }, pageUrl: 'https://example.test/', dryRun: false,
  }), /allowWrite/);
  const plan = buildReplayPlan({
    entry: { method: 'POST', url: 'https://example.test/api' }, pageUrl: 'https://example.test/', allowWrite: true,
  });
  assert.equal(plan.allowWrite, true);
});

test('重放可覆盖白名单参数，但不能覆盖 URL、Cookie 或 Authorization', () => {
  const plan = buildReplayPlan({
    entry: { method: 'POST', url: 'https://example.test/api', requestHeaders: { 'content-type': 'application/x-www-form-urlencoded' } },
    requestBody: 'name=old&code=123',
    pageUrl: 'https://example.test/', allowWrite: true, dryRun: false,
    overrides: { name: 'new' },
  });
  assert.equal(plan.body, 'name=new&code=123');
  assert.throws(() => buildReplayPlan({
    entry: { method: 'POST', url: 'https://example.test/api' }, pageUrl: 'https://example.test/', allowWrite: true,
    overrides: { cookie: 'stolen' },
  }), /not allowed/);
});

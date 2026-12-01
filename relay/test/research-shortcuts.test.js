import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer, BASE_TIMEOUTS_EXPORT, QUEUED_TOOLS_EXPORT } from '../src/mcp-server.js';
import { setExtensionWs, handleExtensionMessage } from '../src/bridge.js';

const received = [];
const fakeWs = {
  readyState: 1,
  send(data) {
    const message = JSON.parse(data);
    received.push({ tool: message.params?.tool, arguments: message.params?.arguments ?? message.params });
    queueMicrotask(() => handleExtensionMessage(JSON.stringify({
      id: message.id, result: { content: [{ type: 'text', text: 'ok' }] },
    })));
  },
};

async function connectClient() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildMcpServer().connect(serverTransport);
  const client = new Client({ name: 'research-shortcuts-test', version: '1' });
  await client.connect(clientTransport);
  return client;
}

test('调研快捷工具完整注册为 49 个工具', async () => {
  const client = await connectClient();
  const { tools } = await client.listTools();
  assert.equal(tools.length, 49);
  for (const name of ['network_wait', 'network_contract', 'request_replay', 'inspect_form', 'tab_workspace']) {
    assert.ok(tools.some(tool => tool.name === name), `${name} 未注册`);
  }
});

test('network_wait 与 network_list 的增量参数、默认 dry-run 和重放安全字段正确下发', async () => {
  setExtensionWs(fakeWs);
  const client = await connectClient();
  received.length = 0;
  await client.callTool({ name: 'network_wait', arguments: {
    tabId: '5', urlPattern: '/api', sinceSeq: '12', timeoutMs: '2000',
  } });
  assert.deepEqual(received[0].arguments, {
    tabId: 5, urlPattern: '/api', sinceSeq: 12, timeoutMs: 2000,
  });
  received.length = 0;
  await client.callTool({ name: 'network_list', arguments: { tabId: 5, sinceSeq: '12' } });
  assert.equal(received[0].arguments.sinceSeq, 12);
  received.length = 0;
  await client.callTool({ name: 'request_replay', arguments: { tabId: '5', seq: '8', overrides: { name: 'new' } } });
  assert.equal(received[0].arguments.dryRun, true);
  assert.equal(received[0].arguments.allowWrite, false);
  assert.deepEqual(received[0].arguments.overrides, { name: 'new' });
});

test('click 支持文本作用域，缺少全部定位条件时仍拒绝', async () => {
  setExtensionWs(fakeWs);
  const client = await connectClient();
  received.length = 0;
  const result = await client.callTool({ name: 'click', arguments: {
    tabId: '5', text: '前往绑定', withinText: '虚拟MFA', exact: 'true', waitText: '添加MFA设备',
  } });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(received[0].arguments.text, '前往绑定');
  assert.equal(received[0].arguments.withinText, '虚拟MFA');
  assert.equal(received[0].arguments.exact, true);
  const bad = await client.callTool({ name: 'click', arguments: { tabId: 5 } });
  assert.equal(bad.isError, true);
});

test('录制网络报告与可见表单参数注册，录制开关默认关闭', async () => {
  setExtensionWs(fakeWs);
  const client = await connectClient();
  received.length = 0;
  await client.callTool({ name: 'record_start', arguments: { tabId: 5, captureNetwork: 'true' } });
  assert.equal(received[0].arguments.captureNetwork, true);
  received.length = 0;
  await client.callTool({ name: 'inspect_form', arguments: { tabId: '5', includeValues: 'false' } });
  assert.equal(received[0].arguments.scope, 'visible-dialog');
  assert.equal(received[0].arguments.includeValues, false);
  received.length = 0;
  await client.callTool({ name: 'tab_workspace', arguments: { sourceTabId: '5', group: 'research' } });
  assert.equal(received[0].arguments.sourceTabId, 5);
});

test('新工具超时覆盖执行预算，重放进入同 tab 写操作队列', () => {
  assert.ok(BASE_TIMEOUTS_EXPORT.network_wait >= 125000);
  assert.ok(BASE_TIMEOUTS_EXPORT.tab_workspace >= 40000);
  assert.ok(BASE_TIMEOUTS_EXPORT.request_replay >= 30000);
  assert.ok(QUEUED_TOOLS_EXPORT.has('request_replay'));
});

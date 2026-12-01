import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../src/mcp-server.js';
import { setExtensionWs, handleExtensionMessage } from '../src/bridge.js';
import { setFlowsDir } from '../src/flows-store.js';

async function connectClient() {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await buildMcpServer().connect(st);
  const client = new Client({ name: 'report-test', version: '1' });
  await client.connect(ct);
  return client;
}

const report = {
  version: 1,
  recordedAt: '2026-11-30T00:00:00.000Z',
  steps: [{ index: 1, tool: 'click', note: '下一步', requests: [{ seq: 1, method: 'POST', url: 'https://example.test/api', status: 200 }] }],
  unassigned: [],
  markdown: '# 浏览器调研报告\n\n## 1. [click] 下一步\n- #1 POST https://example.test/api → 200',
};

async function withFlow(t, { named = true, report: withReport = report } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'browser-mcp-report-'));
  t.after(async () => { setFlowsDir(path.join(os.homedir(), '.browser-mcp', 'flows')); await rm(dir, { recursive: true, force: true }); });
  setFlowsDir(dir);
  setExtensionWs({
    readyState: 1,
    send(data) {
      const msg = JSON.parse(data);
      queueMicrotask(() => handleExtensionMessage(JSON.stringify({
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Recording stopped' }],
          ...(withReport ? { researchReport: withReport } : {}),
          ...(named ? { saveFlow: { name: '调研', flow: { steps: [{ tool: 'click', ts: 1 }] }, ...(withReport ? { researchReport: withReport } : {}) } } : {}),
        },
      })));
    },
  });
  return { dir, client: await connectClient() };
}

test('命名录制将结构化报告存入流程并另存 Markdown 报告', async t => {
  const { dir, client } = await withFlow(t);
  const result = await client.callTool({ name: 'record_stop', arguments: { tabId: 1, name: '调研' } });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const flow = JSON.parse(await readFile(path.join(dir, '调研.json'), 'utf8'));
  assert.equal(flow.researchReport.steps[0].requests[0].method, 'POST');
  assert.match(await readFile(path.join(dir, '调研.report.md'), 'utf8'), /浏览器调研报告/);
  assert.match(result.content[0].text, /report:/);
});

test('未命名录制也可将报告导出到绝对路径', async t => {
  const { dir, client } = await withFlow(t, { named: false });
  const destination = path.join(dir, 'unnamed.md');
  const result = await client.callTool({ name: 'record_stop', arguments: { tabId: 1, saveTo: destination } });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.match(await readFile(destination, 'utf8'), /浏览器调研报告/);
});

test('未开启网络报告时不创建 report 文件', async t => {
  const { dir, client } = await withFlow(t, { report: undefined });
  await client.callTool({ name: 'record_stop', arguments: { tabId: 1, name: '普通录制' } });
  await assert.rejects(stat(path.join(dir, '普通录制.report.md')), /ENOENT/);
});

test('M2: 无 name 无 saveTo 时报告 markdown 直接随结果返回', async t => {
  const { client } = await withFlow(t, { named: false });
  const result = await client.callTool({ name: 'record_stop', arguments: { tabId: 1 } });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.content.some(c => c.type === 'text' && c.text.includes('浏览器调研报告')));
});

test('M3: 删除流程一并清理 report.md，导出 JSON 附带报告', async t => {
  const { dir, client } = await withFlow(t);
  await client.callTool({ name: 'record_stop', arguments: { tabId: 1, name: '调研' } });
  const exportDir = path.join(dir, 'exported');
  const exported = await client.callTool({ name: 'record_export_json', arguments: { name: '调研', saveTo: exportDir } });
  assert.notEqual(exported.isError, true, JSON.stringify(exported));
  await stat(path.join(exportDir, '调研.report.md'));
  const deleted = await client.callTool({ name: 'record_delete', arguments: { name: '调研' } });
  assert.notEqual(deleted.isError, true, JSON.stringify(deleted));
  await assert.rejects(stat(path.join(dir, '调研.report.md')), /ENOENT/);
});

// RESPONSE_CAP（S4）的端到端测试：relay 层出站总预算兜底。
//
// 各工具的 max_chars/bodyLimit 只管自己，多 frame 合并 + 多 content 项叠加后整体仍可能
// 超过 MCP 客户端的硬性拒收线（Claude Code 约 25K token，按快照 ~3 chars/token 折算
// ≈ 80K 字符）。超限时 relay 把最长文本项落盘、替换为「前 2000 字符 + 路径 + 收窄建议」，
// 保证信息可获得且不撑爆客户端。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../src/mcp-server.js';
import { setExtensionWs, handleExtensionMessage } from '../src/bridge.js';

const sentMessages = [];
let fakeResponder = () => ({ content: [{ type: 'text', text: 'ok' }] });

const fakeWs = {
  readyState: 1,
  send(data) {
    const msg = JSON.parse(data);
    sentMessages.push(msg);
    if (typeof msg.id !== 'number') return;
    queueMicrotask(() => {
      handleExtensionMessage(JSON.stringify({ id: msg.id, result: fakeResponder(msg) }));
    });
  },
};

async function connectClient() {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await buildMcpServer().connect(st);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
  return client;
}

test('RESPONSE_CAP：单个超大文本被落盘并替换为路径指引', async () => {
  setExtensionWs(fakeWs);
  fakeResponder = () => ({
    // 120K 字符，明显超过 80K 预算
    content: [{ type: 'text', text: 'A'.repeat(120000) }],
  });
  const client = await connectClient();
  const res = await client.callTool({ name: 'read_page', arguments: { tabId: 7 } });
  const text = res.content.map((c) => c.text ?? '').join('\n');

  assert.ok(text.length < 120000, '返回不应仍是全文');
  assert.ok(text.length < 20000, `应大幅缩短，实际 ${text.length}`);
  assert.match(text, /truncated: 120000 chars total/, '应报告原始长度');
  assert.match(text, /response exceeded the 80000-char cap/, '应说明触发了总预算');
  assert.match(text, /saved to .*text-\d+-[0-9a-f]+\.txt/, '应给出落盘路径');
  assert.match(text, /Read that file only if needed/, '应给出可操作的后续指引');
  assert.match(text, /max_chars \/ bodyLimit \/ depth \/ filter/, '应提示如何收窄请求');

  // 落盘文件确实存在，且内容是完整原文（信息不丢）
  const file = text.match(/saved to (\/[^\s.]*\.txt)/)?.[1];
  assert.ok(file, '应能解析出落盘路径');
  const saved = await fsp.readFile(file, 'utf8');
  assert.equal(saved.length, 120000, '落盘应为完整原文');
  await fsp.unlink(file).catch(() => {});
});

test('RESPONSE_CAP：未超预算时原样返回，不做任何改动', async () => {
  setExtensionWs(fakeWs);
  const payload = 'B'.repeat(50000); // 50K < 80K
  fakeResponder = () => ({ content: [{ type: 'text', text: payload }] });
  const client = await connectClient();
  const res = await client.callTool({ name: 'read_page', arguments: { tabId: 7 } });
  assert.equal(res.content[0].text, payload, '预算内不应改动内容');
  assert.ok(!res.content[0].text.includes('truncated:'), '不应出现截断标记');
});

test('RESPONSE_CAP：多个文本项叠加超限时从最大项开始处理', async () => {
  setExtensionWs(fakeWs);
  fakeResponder = () => ({
    content: [
      { type: 'text', text: 'small: ' + 'x'.repeat(100) },
      { type: 'text', text: 'large: ' + 'y'.repeat(90000) },
    ],
  });
  const client = await connectClient();
  const res = await client.callTool({ name: 'read_page', arguments: { tabId: 7 } });
  const all = res.content.map((c) => c.text ?? '').join('');
  assert.ok(all.length < 80000, `总和应回到预算内，实际 ${all.length}`);
  assert.ok(all.includes('small:'), '小项应保持原样');
  assert.match(all, /truncated: 90007 chars total/, '最大项应被落盘');

  const file = all.match(/saved to (\/[^\s.]*\.txt)/)?.[1];
  if (file) await fsp.unlink(file).catch(() => {});
});

test('RESPONSE_CAP：仅图片无文本时不做文本预算处理', async () => {
  setExtensionWs(fakeWs);
  fakeResponder = () => ({
    content: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
  });
  const client = await connectClient();
  const res = await client.callTool({ name: 'screenshot', arguments: { tabId: 7 } });
  // 小图不触发 spillLargeImages，也不该被 capResponseText 误伤
  assert.equal(res.content[0].type, 'image');
  assert.equal(res.content[0].data, 'iVBORw0KGgo=');
});
// 边界验证：直接复用 response-cap.test.js 的 harness，构造评审实证的膨胀场景
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../src/mcp-server.js';
import { setExtensionWs, handleExtensionMessage } from '../src/bridge.js';

let responder = () => ({ content: [{ type: 'text', text: 'ok' }] });
const fakeWs = { readyState: 1, send(d){ const m=JSON.parse(d); if(typeof m.id!=='number')return; queueMicrotask(()=>handleExtensionMessage(JSON.stringify({id:m.id,result:responder()}))); } };
async function client(){ const [ct,st]=InMemoryTransport.createLinkedPair(); await buildMcpServer().connect(st); const c=new Client({name:'t',version:'0'}); await c.connect(ct); return c; }

async function call(shape){
  responder = () => shape;
  const c = await client();
  const r = await c.callTool({ name:'read_page', arguments:{ tabId: 7 } });
  return r;
}
const totalOf = (res) => res.content.reduce((n,c)=>n+(c.text?.length||0),0);

test('边界：大量短文本项叠加不再膨胀，总额回到预算内', async () => {
  setExtensionWs(fakeWs);
  for (const [n, len] of [[50,2000],[40,2100],[60,1900]]) {
    const res = await call({ content: Array.from({length:n},()=>({type:'text',text:'x'.repeat(len)})) });
    const total = totalOf(res);
    assert.ok(total <= 80000, `${n}×${len}：处理后 ${total} 仍超 80K`);
    assert.ok(res.content.some(c=>c.text?.includes('truncated')||c.text?.includes('hard-truncated')),
      '应有截断说明，让用户知道内容被收窄');
  }
});

test('边界：单个大文本项仍走落盘替换（不触发硬截断）', async () => {
  setExtensionWs(fakeWs);
  const res = await call({ content: [{ type:'text', text:'y'.repeat(100000) }] });
  assert.ok(totalOf(res) <= 80000);
  assert.match(res.content[0].text, /saved to .*text-.*\.txt/, '单大项应落盘并给路径');
});

test('边界：混合形态（一个大项 + 多个中项）总额受控', async () => {
  setExtensionWs(fakeWs);
  const res = await call({ content: [
    { type:'text', text:'y'.repeat(90000) },
    ...Array.from({length:30},()=>({type:'text',text:'m'.repeat(1500)})),
  ]});
  assert.ok(totalOf(res) <= 80000);
});

test('预算内：不触发任何截断（保持原样）', async () => {
  setExtensionWs(fakeWs);
  const res = await call({ content: Array.from({length:50},()=>({type:'text',text:'n'.repeat(1000)})) });
  assert.equal(totalOf(res), 50000);
  assert.ok(!res.content.some(c=>c.text?.includes('truncated')));
});

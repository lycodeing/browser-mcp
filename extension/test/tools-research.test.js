import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPageTools } from '../tools/page-tools.js';
import { createTabsTool } from '../tools/tabs.js';

const ok = content => ({ content });
const err = msg => ({ content: [{ type: 'text', text: `Error: ${msg}` }], isError: true });
const text = result => result.content[0].text;

function pageSetup(results) {
  const calls = [];
  const tools = createPageTools({
    chrome: {
      scripting: { executeScript: async options => { calls.push(options); return options.target.allFrames ? results : [results[0]]; } },
      debugger: { sendCommand: async () => ({}) },
    }, ok, err, ensureCdp: async () => {}, ensureCs: async () => {},
    runInRefFrame: async () => {}, getElemCoords: async () => null, sleep: async () => {}, frameContexts: new Map(),
  });
  return { tools, calls };
}

test('inspect_form 合并各 frame 的表单摘要，返回可直接操作的带 frame ref', async () => {
  const { tools } = pageSetup([
    { frameId: 0, result: { scope: 'visible-dialog', title: '设备', fields: [{ ref: 'ref_1', name: 'name' }] } },
    { frameId: 3, result: { scope: 'visible-dialog', title: '保护', fields: [{ ref: 'ref_4', name: 'code' }] } },
  ]);
  const result = await tools.toolInspectForm({ tabId: 1 });
  assert.ok(!result.isError);
  const output = JSON.parse(text(result));
  assert.equal(output.frames.length, 2);
  assert.equal(output.frames[1].fields[0].ref, 'f3.ref_4');
});

test('findTextTarget 明确返回多候选与零匹配，点击层不得猜测', async () => {
  const { tools } = pageSetup([{ frameId: 0, result: { matches: [{ ref: 'ref_1', text: '确定' }, { ref: 'ref_2', text: '确定' }] } }]);
  const result = await tools.toolFindTextTarget({ tabId: 1, text: '确定' });
  assert.equal(result.isError, true);
  assert.match(text(result), /Multiple/);
  const none = await tools.toolFindTextTarget({ tabId: 1, text: '不存在' });
  assert.equal(none.isError, true);
});

function tabsSetup({ probeError } = {}) {
  const tabs = [{ id: 10, url: 'https://example.test/page', windowId: 2, active: true }];
  const calls = [];
  const tools = createTabsTool({
    chrome: {
      tabs: {
        get: async id => tabs.find(t => t.id === id),
        create: async props => { calls.push(props); const tab = { id: 11, windowId: 2, ...props }; tabs.push(tab); return tab; },
        group: async () => 50,
      },
      tabGroups: { query: async () => [], update: async () => {} },
    }, ok, err, waitForLoad: async () => true, sleep: async () => {},
    probeTab: async () => { if (probeError) throw new Error(probeError); return { contentScriptReady: true, cdpAttached: true }; },
  });
  return { tools, calls };
}

test('tab_workspace 从源标签复制 URL，保留原标签，并返回新标签能力状态', async () => {
  const { tools, calls } = tabsSetup();
  const result = await tools.toolTabWorkspace({ sourceTabId: 10, group: 'research' });
  assert.ok(!result.isError);
  assert.equal(calls[0].url, 'https://example.test/page');
  const output = JSON.parse(text(result));
  assert.equal(output.sourceTabId, 10);
  assert.equal(output.tabId, 11);
  assert.equal(output.contentScriptReady, true);
  assert.equal(output.cdpAttached, true);
});

test('tab_workspace CDP 预检失败仍返回可用标签与恢复提示，不删除原标签', async () => {
  const { tools } = tabsSetup({ probeError: 'debugger unavailable' });
  const result = await tools.toolTabWorkspace({ sourceTabId: 10 });
  assert.ok(!result.isError);
  const output = JSON.parse(text(result));
  assert.equal(output.cdpAttached, false);
  assert.match(output.lastAttachError, /debugger unavailable/);
  assert.match(output.recovery, /read_page/);
});

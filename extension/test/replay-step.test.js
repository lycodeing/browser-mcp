// replayStep 错误传播的测试（C1-ext 验收线 + record_run 传递链零覆盖盲区）。
//
// 评审判定的核心盲区：replayStep 旧实现用 `return void (await toolClick(...))` 丢弃
// 工具的 {content, isError:true} 错误返回对象——ref 在"定位成功→真正执行"之间失效、
// CDP 坐标解析失败、表单写入失败等全部被记成成功步骤，strict 也拦不住
// （strict 只在 replayStep 抛出时才中断，而这些路径不抛）。
//
// 本文件以「截源码 + new Function 求值」的方式（与 form-input-multi.test.js 同手法）
// 直接驱动 background.js 的 replayStep，验证错误对象被正确翻译成 strict 抛出 /
// 非 strict skipped。这是唯一能锁住 C1-ext 的测试路径（background.js 无法整体 import）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SRC = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'background.js'), 'utf8',
);

const ok = (content) => ({ content });
const err = (msg) => ({ content: [{ type: 'text', text: `Error: ${msg}` }], isError: true });
const textOf = (r) => (r?.content || []).map((c) => c?.text || '').join('\n');

// 从 background.js 源码截取 replayStep 及其依赖，在受控闭包里求值。
// 注入的 findElementByTargetWithHeal / 各 tool* / resolveStepVariables / describeTarget
// 由测试替身实现——C1-ext 的关键是验证 replayStep 对 tool* 返回值的检查逻辑。
function loadReplayStep({ toolResults = {}, foundResult = { ref: 'ref_1' } } = {}) {
  // 截取 replayStep 函数（含其内部 runTool 定义，到函数结束）
  const start = SRC.indexOf('async function replayStep(');
  assert.ok(start !== -1, 'background.js 应包含 replayStep');
  // 找到函数体的结尾：从 start 起找下一个顶级 "async function" 或 "function " 声明
  const rest = SRC.slice(start);
  const m = rest.match(/\nasync function \w+\(|\nfunction \w+\(/);
  assert.ok(m && m.index > 0, '应能定位 replayStep 的结束位置');
  const body = rest.slice(0, m.index);

  // 依赖替身
  const findElementByTargetWithHeal = async () => foundResult;
  const describeTarget = (t) => JSON.stringify(t);
  const resolveStepVariables = (v) => ({ value: v, resolved: [], missing: [] });
  const calls = [];
  const mkTool = (name) => async (args) => {
    calls.push({ name, args });
    return toolResults[name]; // 由用例指定返回 {isError:true} 或 ok 形态
  };

  const factory = new Function(
    'findElementByTargetWithHeal', 'describeTarget', 'resolveStepVariables',
    'toolNavigate', 'toolWaitFor', 'toolDownloads', 'toolComputer', 'toolClick', 'toolFormInput',
    `${body}\nreturn replayStep;`,
  );
  const replayStep = factory(
    findElementByTargetWithHeal, describeTarget, resolveStepVariables,
    mkTool('toolNavigate'), mkTool('toolWaitFor'), mkTool('toolDownloads'),
    mkTool('toolComputer'), mkTool('toolClick'), mkTool('toolFormInput'),
  );
  return { replayStep, calls };
}

const clickStep = { tool: 'click', args: { target: { text: '提交' } } };

test('C1：click 成功（toolClick 返回 ok）时正常完成，不报 skipped', async () => {
  const { replayStep } = loadReplayStep({
    toolResults: { toolClick: ok([{ type: 'text', text: 'Click at (10,20)' }]) },
  });
  const out = await replayStep(7, clickStep, true, {});
  assert.equal(out, undefined, '成功路径应返回 undefined（由 toolRecordRun 记成功）');
});

test('C1：click 的 toolClick 返回 isError 对象时，strict 必须抛出（旧实现静默报成功）', async () => {
  const { replayStep } = loadReplayStep({
    toolResults: { toolClick: err('Element not found: ref_1 — detached') },
  });
  await assert.rejects(
    () => replayStep(7, clickStep, true, {}),
    /Element not found|detached/,
    'strict 模式下工具返回 isError 必须抛出，否则失败被记成成功',
  );
});

test('C1：click 的 toolClick 返回 isError 对象时，非 strict 返回 skipped 而非成功', async () => {
  const { replayStep } = loadReplayStep({
    toolResults: { toolClick: err('Element not found: ref_1') },
  });
  const out = await replayStep(7, clickStep, false, {});
  assert.equal(out.skipped, true, '非 strict 应标记 skipped 而非成功');
  assert.match(out.reason, /Element not found/);
});

test('C1：form_input 的 toolFormInput 返回 isError 时同样被拦截', async () => {
  const step = { tool: 'form_input', args: { target: { placeholder: '密码' }, value: '{{password}}' } };
  const { replayStep } = loadReplayStep({
    toolResults: { toolFormInput: err('ref_1 is not a form control') },
  });
  await assert.rejects(
    () => replayStep(7, step, true, { password: 'x' }),
    /not a form control/,
  );
});

test('C1：navigate / wait_for / key 的错误对象也被统一拦截', async () => {
  const nav = { tool: 'navigate', args: { url: 'https://a.com' } };
  const { replayStep } = loadReplayStep({
    toolResults: { toolNavigate: err('Navigation failed: net::ERR_ABORTED') },
  });
  await assert.rejects(() => replayStep(7, nav, true, {}), /ERR_ABORTED|Navigation failed/);
});

test('C1：错误对象的文本里会剥掉 Error: 前缀，避免重复', async () => {
  const { replayStep } = loadReplayStep({
    toolResults: { toolClick: err('something went wrong') },
  });
  const out = await replayStep(7, clickStep, false, {});
  assert.ok(!out.reason.startsWith('Error:'), 'reason 不应重复 Error: 前缀');
  assert.equal(out.reason, 'something went wrong');
});

test('正向：定位失败（found.error）仍走原有的 not found 分支，不受 runTool 影响', async () => {
  const { replayStep } = loadReplayStep({
    foundResult: { error: 'no matching element' },
    toolResults: {},
  });
  const out = await replayStep(7, clickStep, false, {});
  assert.equal(out.skipped, true);
  assert.match(out.reason, /no matching element/);
});
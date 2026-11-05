// lib/replay.js 的测试：录制步骤的变量注入（S16）。
// 录制时密码存 {{password}}，回放时注入实值——凭据不进 flows JSON / GIF / 模型上下文。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveStepVariables } from '../lib/replay.js';

test('无占位符时原样返回，resolved/missing 为空', () => {
  const r = resolveStepVariables('普通文本', { password: 'x' });
  assert.equal(r.value, '普通文本');
  assert.deepEqual(r.resolved, []);
  assert.deepEqual(r.missing, []);
});

test('{{password}} 被注入实值，且 resolved 记录变量名', () => {
  const r = resolveStepVariables('{{password}}', { password: 'p@ssw0rd!' });
  assert.equal(r.value, 'p@ssw0rd!');
  assert.deepEqual(r.resolved, ['password']);
  assert.deepEqual(r.missing, []);
});

test('多个占位符同时注入', () => {
  const r = resolveStepVariables('{{user}}:{{password}}', { user: 'alice', password: 's3cret' });
  assert.equal(r.value, 'alice:s3cret');
  assert.deepEqual(r.resolved.sort(), ['password', 'user']);
});

test('缺变量时保留占位符原文并报 missing（不静默填空值）', () => {
  const r = resolveStepVariables('{{password}}', {});
  assert.equal(r.value, '{{password}}', '占位符原文要留着，便于错误信息指认');
  assert.deepEqual(r.missing, ['password']);
});

test('部分缺失：已给的替换、缺的保留并报告', () => {
  const r = resolveStepVariables('{{user}}:{{password}}', { user: 'alice' });
  assert.equal(r.value, 'alice:{{password}}');
  assert.deepEqual(r.resolved, ['user']);
  assert.deepEqual(r.missing, ['password']);
});

test('旧流程的 <REDACTED> 按 {{password}} 处理（向后兼容）', () => {
  const withVar = resolveStepVariables('<REDACTED>', { password: 'old-flow-pass' });
  assert.equal(withVar.value, 'old-flow-pass');
  assert.deepEqual(withVar.resolved, ['password']);

  // 没给 password 时视为缺失，避免把 <REDACTED> 当普通文本填进输入框
  const withoutVar = resolveStepVariables('<REDACTED>', {});
  assert.equal(withoutVar.value, '<REDACTED>');
  assert.deepEqual(withoutVar.missing, ['password']);
});

test('非字符串值原样返回（boolean/number 字段不受影响）', () => {
  assert.equal(resolveStepVariables(true, { password: 'x' }).value, true);
  assert.equal(resolveStepVariables(42, {}).value, 42);
});

test('variables 为空/非法时不抛错', () => {
  assert.deepEqual(resolveStepVariables('{{a}}', undefined).missing, ['a']);
  assert.deepEqual(resolveStepVariables('{{a}}', null).missing, ['a']);
  assert.deepEqual(resolveStepVariables('{{a}}', 'not-an-object').missing, ['a']);
});

test('注入值不被二次解析（值里含 {{ }} 不递归替换）', () => {
  const r = resolveStepVariables('{{a}}', { a: '{{b}}', b: 'should-not-appear' });
  assert.equal(r.value, '{{b}}', '只做一趟替换，注入内容不再被当作模板');
});

test('返回值本身不包含变量名回显（避免日志泄漏语义）', () => {
  const r = resolveStepVariables('前缀{{token}}后缀', { token: 'abc123' });
  assert.equal(r.value, '前缀abc123后缀');
  // resolved 只记名字，便于回执说明"注入了 token"，而不用打印值
  assert.deepEqual(r.resolved, ['token']);
});
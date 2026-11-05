// 录制回放的纯逻辑：步骤变量注入（S16）。不依赖 chrome，便于单测。
//
// 录制时密码字段存 {{password}} 占位符，回放时由调用方提供实值，凭据因此不进
// flows JSON、不进导出的 GIF、也不进模型上下文（参考 Stagehand 的 %variableName%）。
// 旧流程里的 '<REDACTED>' 现在按 {{password}} 处理，保持向后兼容。

const SECRET_PLACEHOLDER_RE = /\{\{(\w+)\}\}/g;

/**
 * 用 variables 解析步骤里的 {{name}} 占位符。
 * 返回 { value, resolved, missing }：
 *   - resolved：实际被替换的变量名（用于回执说明注入了什么；返回值本身绝不回显）
 *   - missing：出现但调用方没给的变量名（调用方据此提示补参，而不是把占位符原样填进输入框）
 * 没有占位符时原样返回（value 不变，两个数组为空）。
 */
export function resolveStepVariables(value, variables) {
  if (typeof value !== 'string') return { value, resolved: [], missing: [] };
  const vars = variables && typeof variables === 'object' ? variables : {};
  const resolved = [];
  const missing = [];

  // 旧语义：<REDACTED> 等价于 {{password}}，但只在调用方确实给了 password 时替换
  if (value === '<REDACTED>') {
    if (Object.prototype.hasOwnProperty.call(vars, 'password')) {
      resolved.push('password');
      return { value: String(vars.password), resolved, missing };
    }
    // 没给 password：仍视为缺失，让回放明确报错而不是填个空值
    missing.push('password');
    return { value, resolved, missing };
  }

  const out = value.replace(SECRET_PLACEHOLDER_RE, (_m, name) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) {
      missing.push(name);
      return _m; // 保留占位符原文，让失败信息能指认缺哪个变量
    }
    resolved.push(name);
    return String(vars[name]);
  });
  return { value: out, resolved, missing };
}
// 调研用网络契约：默认保留结构和普通业务值，遮蔽认证信息与秘密参数。
// 此模块不读取浏览器状态，输出可安全进入 MCP 文本和本地调研报告。

const SECRET_KEY = /(secret|seed|token|pass(word)?|passwd|credential|authorization|cookie|csrf|xsrf|cftk|otp|totp|(?:^|[^a-z])pin(?:[^a-z]|$)|(?:^|[^a-z])pin.*code|(?:^|[^a-z])auth(?:[^a-z]|$)|authcode|mfa.*code|.*regcode|api[-_]?key|access[-_]?key|private[-_]?key|security[-_]?answer|ticket|session|jwt|signature|verify.*code|sms.*code|(?:^|["'\s:=\\])code(?:["'\s:=\\]|$)|bearer|one-time-code)/i;
const SECRET_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key',
  'x-auth-token', 'x-csrf-token', 'x-xsrf-token', 'cftk',
]);
const FORBIDDEN_OVERRIDES = new Set([
  'url', 'method', 'headers', 'header', 'cookie', 'authorization', 'host', 'origin', 'referer',
  '__proto__', 'constructor', 'prototype',
]);
// 重放时浏览器自行携带或不应由重放注入的头；与 SECRET_HEADERS 共用同一敏感判定。
const UNSAFE_REPLAY_HEADERS = new Set(['host', 'origin', 'referer', 'content-length', 'connection']);
const REDACTED = '<redacted>';
// 超长正文只做键名级脱敏的硬上限：防止同步正则把 MV3 service worker 卡死。
const MAX_REDACT_CHARS = 256 * 1024;
const JWT_SHAPE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const BEARER_SHAPE = /\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi;

function sensitiveKey(key) {
  return SECRET_KEY.test(String(key));
}

function redactValue(value) {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, sensitiveKey(key) ? REDACTED : redactValue(item),
    ]));
  }
  return typeof value === 'string' ? redactText(value) : value;
}

export function redactText(input) {
  let text = String(input ?? '');
  if (text.length > MAX_REDACT_CHARS) {
    // 超限正文不再跑全文正则；截断展示路径已先截断，这里兜底 saveTo 等全量场景。
    return `${text.slice(0, MAX_REDACT_CHARS)}\n…[body exceeds ${MAX_REDACT_CHARS} characters; only the head is shown, use rawBody:true with saveTo for the full content]`;
  }
  // 内嵌 multipart（服务端回显 received、JSON 字符串包装、同行前缀）必须先于 kv
  // 正则处理：kv 会把 name="password" 改写成 name=<redacted>（剥引号），随后段匹配
  // 失败导致整段明文放行。先按段遮蔽值，后续 kv 无秘密可吃。
  // 门槛容忍任意层转义（name=\" / name=\\\" …），双层网关包装与单层同口径。
  if (/Content-Disposition:/i.test(text) && /name=\\*["']/i.test(text)) {
    text = redactMultipart(text);
    if (/\\r\\n|\\n/.test(text)) text = redactEscapedMultipart(text);
    // 双层包装：外层 JSON 字符串值本身又是 JSON 文本（含 multipart）。逐字符串值
    // 解一层转义后递归处理，再转义回去；只动含 multipart 的值，不破坏其余结构。
    if (/\\\\r\\\\n|\\\\n/.test(text)) text = redactDoubleWrapped(text);
  }
  // JSON 字符串值单独处理，避免正则吃掉引号或把后续普通字段一并遮蔽。
  // 键部分限定为不含引号/冒号的短串并锚定冒号，避免未闭合引号引发平方级回溯。
  text = text.replace(/(["'][^"':\n]{1,200}["']\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g,
    (match, prefix, value) => sensitiveKey(prefix.replace(/["':\s\\]/g, '')) ? `${prefix}"${REDACTED}"` : match);
  // 非法 JSON 退化路径：原文里内嵌的转义键值 \"code\":\"X\" 没有外层引号包裹，
  // 单独按转义形态遮蔽（键名剥反斜杠后判定）。
  text = text.replace(/(\\"[^"':\n\\]{1,200}\\"\s*:\s*)\\"(?:\\.|[^"\\])*?\\"/g,
    (match, prefix) => sensitiveKey(prefix.replace(/["':\s\\]/g, '')) ? `${prefix}\\"${REDACTED}\\"` : match);
  // 无引号键的 JSON/对象字面量：{token: x}、password: x（含中文冒号）。
  // Bearer 后跟的是裸 token 而非键值，先行遮蔽避免被当成普通键。
  text = text.replace(/([A-Za-z_][\w.-]{0,100})(\s*[:：]\s*)(?!\s*Bearer\b)([^\s,;&}"']+)/g,
    (match, key, sep, value) => sensitiveKey(key) ? `${key}${sep}${REDACTED}` : match);
  // 键值对锚定在分隔符后起步，避免任意字母起点贪婪吞串再回溯（minified JS/base64 场景）。
  text = text.replace(/(^|[&\s?;,])([A-Za-z_][\w.-]{0,100})(\s*=\s*)([^&\s]*)/g,
    (match, lead, key, equals, value) => sensitiveKey(key) ? `${lead}${key}${equals}${REDACTED}` : match);
  // URL query 内嵌在普通文本时（next=ok?password=x），? 后直接跟键也要命中。
  text = text.replace(/(\?)([A-Za-z_][\w.-]{0,100})(\s*=\s*)([^&\s?#]*)/g,
    (match, lead, key, equals, value) => sensitiveKey(key) ? `${lead}${key}${equals}${REDACTED}` : match);
  text = text.replace(JWT_SHAPE, REDACTED);
  text = text.replace(BEARER_SHAPE, `$1${REDACTED}`);
  return text;
}

export function safeUrl(raw) {
  try {
    const url = new URL(raw);
    for (const key of url.searchParams.keys()) {
      if (sensitiveKey(key)) url.searchParams.set(key, REDACTED);
    }
    // OAuth implicit flow 等把 token 放在 hash；hash 内可能是 kv 串也可能是裸 JWT。
    // 键可能百分号编码（%74oken），先解码再判定；含字面 ' & ' 的值不做往返替换。
    if (url.hash) {
      let inner = url.hash.slice(1);
      try { inner = decodeURIComponent(inner); } catch { /* 非编码原样 */ }
      const hadLiteralSpaceAmp = inner.includes(' & ');
      const masked = redactText(inner.includes('=') ? inner.replace(/&/g, ' & ') : inner);
      url.hash = hadLiteralSpaceAmp ? masked : masked.replace(/ & /g, '&');
    }
    return url.toString();
  } catch {
    return redactText(raw);
  }
}

function redactFormValue(value) {
  // 表单值可能内嵌编码后的 JSON/键值串（payload=%7B%22password%22…），解码后同口径递归。
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { /* 非编码值原样 */ }
  const masked = redactText(decoded);
  return masked === decoded ? value : masked;
}

function redactMultipart(text) {
  // multipart：按 boundary 分段，每段 = 头块 + 空行 + 值。逐段线性扫描，不用嵌套
  // 量词正则（恶意头堆叠会平方级回溯）。name 支持双/单引号与 filename 尾参；
  // 头行数不设上限——超限不再整段放行，敏感段的值一律遮蔽。
  const boundaryMatch = text.match(/(?:^|\r?\n)--([^\r\n]+)/);
  if (!boundaryMatch) return text;
  const raw = boundaryMatch[1].replace(/[\s.]+$/, '');
  // 同行前缀 + 单段时首个匹配可能落在闭合行。真实浏览器 boundary 本体以 -- 开头
  // （----WebKitFormBoundary… / ---------------------------…），闭合行是 token+--。
  // 候选：整行 / 剥尾部闭合标记 --（允许尾随内容）。择优约束：delimiter 必须出现
  // 在行首或换行后（结构正确性）；整行解释能分出敏感段时优先采用，仅当分不出时
  // 才回退剥尾候选——防止值内噪声（x--ax--a…）操纵"分段更多者胜"选错候选。
  const candidates = [raw];
  const closeStrip = raw.replace(/--[^-]*$/, '');
  if (closeStrip && closeStrip !== raw) candidates.push(closeStrip);
  const usable = [];
  for (const token of candidates) {
    const delimiter = `--${token}`;
    const parts = text.split(delimiter);
    let anchored = false;
    let pos = text.indexOf(delimiter);
    while (pos >= 0) {
      if (pos === 0 || text[pos - 1] === '\n') { anchored = true; break; }
      pos = text.indexOf(delimiter, pos + 1);
    }
    if (!anchored) continue;
    const hasSensitive = parts.some((part, i) => i > 0 && part
      && /Content-Disposition:[^\r\n]*[;\s]name=["']([^"']+)["']/i.test(part)
      && sensitiveKey(part.match(/Content-Disposition:[^\r\n]*[;\s]name=["']([^"']+)["']/i)[1]));
    usable.push({ token, parts, hasSensitive });
  }
  if (!usable.length) return text;
  const best = usable.find(c => c.hasSensitive) || usable[0];
  const delimiter = `--${best.token}`;
  return best.parts.map((part, index) => {
    if (index === 0 || !part) return part;
    // name 必须是独立参数（前面是 ; 或空白），否则 [^\r\n]* 会贪婪跳到 filename=，
    // 把文件名当成字段名（name="password"; filename="f.txt" 形态）。
    const nameMatch = part.match(/Content-Disposition:[^\r\n]*[;\s]name=["']([^"']+)["']/i);
    if (!nameMatch || !sensitiveKey(nameMatch[1])) return part;
    const sep = part.search(/\r?\n\r?\n/);
    if (sep < 0) return part;
    // 空行可能是 \r\n\r\n（4 字符）或 \n\n（2 字符），值从空行结束后开始。
    const blankLen = part.startsWith('\r\n', sep) ? 4 : 2;
    const headEnd = sep + blankLen;
    const value = part.slice(headEnd);
    if (!value.trim()) return part;
    return part.slice(0, headEnd) + REDACTED;
  }).join(delimiter);
}

// JSON 字符串包装的回显：换行是字面 \r\n、引号是 \"。提取从 --boundary 到字符串
// 闭合引号（非转义的 "）之间的子串，还原→分段遮蔽→按原形态转义回去，只替换
// multipart 子串，不破坏外层 JSON 结构与前缀。双层包装（网关常见）先递归解一层
// 外层 JSON 字符串，使 detail/saveTo/note 与 contract 口径一致。
function redactEscapedMultipart(text) {
  return text.replace(/--[^"\\\r\n]+(?:\\r\\n|\\n)(?:[^"\\]|\\.)*(?=")/g, (segment) => {
    if (!/Content-Disposition:/i.test(segment)) return segment;
    const real = unescapeJsonString(segment);
    const masked = redactMultipart(real);
    if (masked === real) return segment;
    return escapeJsonString(masked);
  });
}

// 逐字符还原 JSON 字符串转义（含 \\、\t、\uXXXX），不做整体 replace 以免把
// 普通段值里的字面反斜杠加倍。无转义时原样返回。
function unescapeJsonString(s) {
  if (!s.includes('\\')) return s;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\' || i + 1 >= s.length) { out += s[i]; continue; }
    const c = s[++i];
    if (c === 'n') out += '\n';
    else if (c === 'r') out += '\r';
    else if (c === 't') out += '\t';
    else if (c === 'b') out += '\b';
    else if (c === 'f') out += '\f';
    else if (c === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(s.slice(i + 1, i + 5), 16)); i += 4;
    } else out += c; // \" \\ \/ 及未知转义原样取字符
  }
  return out;
}

function escapeJsonString(s) {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
}

// 双层 JSON 包装：外层字符串值本身是 JSON 文本（网关常见 {"msg":"{\"received\":\"…\"}"}）。
// 提取每个外层字符串值，解一层转义后递归 redactText（内层已是单层形态），再转义回去。
// 只替换含 multipart 的值，其余结构原样保留。
function redactDoubleWrapped(text) {
  return text.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) => {
    if (!/Content-Disposition:/i.test(quoted)) return quoted;
    const inner = unescapeJsonString(quoted.slice(1, -1));
    const masked = redactText(inner);
    if (masked === inner) return quoted;
    return `"${escapeJsonString(masked)}"`;
  });
}

function parseBody(raw) {
  const text = String(raw ?? '');
  if (!text) return null;
  try {
    return redactValue(JSON.parse(text));
  } catch { /* 表单或普通文本走下方 */ }
  // multipart 先于表单判定：boundary 行 --B 不含 =，但整段正文可能被表单正则
  // 误判（首段 name="x" 前的 --B\r\nContent-Disposition:… 无 = 时落到文本分支）。
  if (/Content-Disposition:/i.test(text) && /name=["']/i.test(text)) {
    // 与 redactText 同一硬上限：超长正文先截断，防止分段处理在全量恶意正文上耗时。
    const bounded = text.length > MAX_REDACT_CHARS
      ? `${text.slice(0, MAX_REDACT_CHARS)}\n…[body exceeds ${MAX_REDACT_CHARS} characters; only the head is shown, use rawBody:true with saveTo for the full content]`
      : text;
    return { text: redactText(redactMultipart(bounded)) };
  }
  if (/^[^=&\s]+=[\s\S]*$/.test(text)) {
    const params = Object.create(null);
    for (const [key, value] of new URLSearchParams(text)) {
      const safe = sensitiveKey(key) ? REDACTED : redactFormValue(value);
      if (!Object.prototype.hasOwnProperty.call(params, key)) params[key] = safe;
      else if (Array.isArray(params[key])) params[key].push(safe);
      else params[key] = [params[key], safe];
    }
    return { ...params };
  }
  return { text: redactText(text) };
}

function redactHeaders(headers) {
  return Object.fromEntries(Object.entries(headers || {}).map(([key, value]) => [
    key, SECRET_HEADERS.has(key.toLowerCase()) || sensitiveKey(key) ? REDACTED
      : typeof value === 'string' ? redactText(value) : value,
  ]));
}

function redactFailed(failed) {
  if (!failed) return null;
  return { ...failed, ...(failed.errorText ? { errorText: redactText(failed.errorText) } : {}) };
}

export function buildContract(entry, { requestBody = '', responseBody = '', responseBodyError = null } = {}) {
  return {
    seq: entry.seq,
    method: entry.method,
    url: safeUrl(entry.url),
    status: entry.status ?? null,
    durationMs: entry.durationMs ?? null,
    failed: redactFailed(entry.failed),
    request: {
      headers: redactHeaders(entry.requestHeaders),
      params: parseBody(requestBody),
    },
    response: {
      headers: redactHeaders(entry.responseHeaders),
      body: parseBody(responseBody),
      ...(responseBodyError ? { bodyError: redactText(responseBodyError) } : {}),
    },
  };
}

export function buildResearchReport({ recordedAt, steps = [], requests = [] }) {
  const sortedSteps = [...steps].sort((a, b) => (a.ts || 0) - (b.ts || 0));
  const mapped = sortedSteps.map((step, index) => ({
    index: index + 1, tool: step.tool, note: redactText(step.note || ''), requests: [],
  }));
  const unassigned = [];
  for (const request of [...requests].sort((a, b) => a.seq - b.seq)) {
    let owner = -1;
    for (let i = 0; i < sortedSteps.length; i++) {
      if (request.startedAt >= (sortedSteps[i].ts || 0)) owner = i;
    }
    const item = request.contract || buildContract(request, request);
    if (owner < 0) unassigned.push(item);
    else mapped[owner].requests.push(item);
  }
  const lines = [`# 浏览器调研报告`, '', `录制时间：${recordedAt || 'unknown'}`, '',
    '秘密字段已脱敏；请求序号对应录制时的网络缓冲。', ''];
  for (const step of mapped) {
    lines.push(`## ${step.index}. [${step.tool}] ${step.note}`);
    if (!step.requests.length) lines.push('无关联接口。');
    for (const request of step.requests) {
      lines.push(`- #${request.seq} ${request.method} ${request.url} → ${request.status ?? 'pending'}`);
      lines.push('```json', JSON.stringify(request, null, 2), '```');
    }
    lines.push('');
  }
  if (unassigned.length) {
    lines.push('## 首个操作前的请求');
    for (const request of unassigned) lines.push(`- #${request.seq} ${request.method} ${request.url}`);
  }
  return { version: 1, recordedAt, steps: mapped, unassigned, markdown: lines.join('\n') };
}

export function buildReplayPlan({ entry, requestBody = '', pageUrl, allowWrite = false, dryRun = true, overrides = {} }) {
  // 库级自规范化：字符串 'false'/'true' 与工具层同口径，未知值一律 fail-safe。
  const wantsExecute = dryRun === false || dryRun === 'false';
  const writeGranted = allowWrite === true || allowWrite === 'true';
  const target = new URL(entry.url);
  const page = new URL(pageUrl);
  if (!['http:', 'https:'].includes(target.protocol) || target.origin !== page.origin) {
    throw new Error(`request_replay requires a same-origin http(s) URL; page is ${page.origin}, request is ${target.origin}`);
  }
  const method = String(entry.method || 'GET').toUpperCase();
  if (wantsExecute && !['GET', 'HEAD'].includes(method) && !writeGranted) {
    throw new Error(`Replaying ${method} is a write operation; set allowWrite:true explicitly after reviewing the request`);
  }
  for (const key of Object.keys(overrides || {})) {
    if (FORBIDDEN_OVERRIDES.has(key.toLowerCase())) throw new Error(`Override "${key}" is not allowed`);
  }
  let body = requestBody || null;
  const contentType = Object.entries(entry.requestHeaders || {})
    .find(([key]) => key.toLowerCase() === 'content-type')?.[1] || '';
  if (body && Object.keys(overrides || {}).length) {
    if (/application\/json/i.test(contentType)) {
      const parsed = JSON.parse(body);
      if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('JSON overrides require an object request body');
      for (const [key, value] of Object.entries(overrides)) {
        if (!Object.prototype.hasOwnProperty.call(parsed, key)) throw new Error(`Request body has no field "${key}" to override`);
        parsed[key] = value;
      }
      body = JSON.stringify(parsed);
    } else {
      const params = new URLSearchParams(body);
      for (const [key, value] of Object.entries(overrides)) {
        if (!params.has(key)) throw new Error(`Request body has no field "${key}" to override`);
        params.set(key, String(value));
      }
      body = params.toString();
    }
  }
  // 认证类头不随重放发送：Cookie 由浏览器 credentials:include 携带，API-key/CSRF 类
  // 头若静默发出会让 dry-run 审查失真；maskedHeadersSent 明示被剔除的敏感头。
  const maskedHeadersSent = [];
  const headers = Object.fromEntries(Object.entries(entry.requestHeaders || {}).filter(([key]) => {
    const lower = key.toLowerCase();
    if (UNSAFE_REPLAY_HEADERS.has(lower)) return false;
    if (SECRET_HEADERS.has(lower) || sensitiveKey(key)) { maskedHeadersSent.push(key); return false; }
    return true;
  }));
  return {
    url: target.toString(), method,
    ...(!wantsExecute ? {} : { headers, body }),
    credentials: 'include',
    dryRun: !wantsExecute, allowWrite: writeGranted,
    maskedHeadersSent,
    preview: buildContract(entry, { requestBody: body || '', responseBody: '' }),
  };
}
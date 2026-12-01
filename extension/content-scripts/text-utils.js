// content-scripts/text-utils.js
// Exposes globalThis.__textUtils
//
// 页面侧（content script）的文本处理工具，与 lib/text.js 功能等价。两者分属不同
// realm（Service Worker / 页面隔离世界），无法共享模块，故各留一份——**改动必须同步**。
// 必须在其他 content script 之前注入（见 background.js 的 ensureCs 文件顺序）。
//
// 存在理由见 lib/text.js 的头注释：孤立代理会让 MCP 响应序列化失败（三家同类产品
// 都栽过），零宽字符会让 find 对公众号/富文本页面假阴性。

(function () {
  if (globalThis.__textUtils) return;

  function wellFormed(s) {
    if (typeof s !== 'string') return '';
    if (typeof s.toWellFormed === 'function') return s.toWellFormed();
    return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  }

  function safeSlice(s, max) {
    const str = wellFormed(s);
    if (typeof max !== 'number' || Number.isNaN(max)) return '';
    if (max === Infinity) return str; // 不限制时原样返回，避免静默丢内容
    if (max <= 0) return '';
    if (str.length <= max) return str;
    let end = max;
    const last = str.charCodeAt(end - 1);
    if (last >= 0xD800 && last <= 0xDBFF) end--; // 代理对被劈开，丢掉半个
    return str.slice(0, end);
  }

  function normText(s) {
    if (typeof s !== 'string') return '';
    return wellFormed(s)
      .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/[\uE000-\uF8FF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function clipText(s, max) {
    return safeSlice(normText(s), max);
  }

  // 保留段落结构的归一：折叠行内空白但保留换行。get_page_text 用这个——中文文章的
  // 段落信息全靠换行承载，把 \n 也折叠成空格会让正文变成一整坨单行文本。
  function normTextKeepLines(s) {
    if (typeof s !== 'string') return '';
    return wellFormed(s)
      .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/[\uE000-\uF8FF]/g, '')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // 秘密字段判定：与 lib/network-contract.js 的 SECRET_KEY、research-tools.js 的
  // SECRET_FIELD 同口径（三处改动必须同步）。read_page / recorder / inspect_form
  // 共用，保证 type=text 的验证码/票据/PIN 字段与 password 一样不输出明文。
  const SECRET_FIELD = /(secret|seed|token|pass(word)?|passwd|credential|authorization|cookie|csrf|xsrf|cftk|otp|totp|(?:^|[^a-z])pin(?:[^a-z]|$)|(?:^|[^a-z])pin.*code|(?:^|[^a-z])auth(?:[^a-z]|$)|authcode|mfa.*code|.*regcode|api[-_]?key|access[-_]?key|private[-_]?key|security[-_]?answer|ticket|session|jwt|signature|verify.*code|sms.*code|(?:^|[^a-z])code(?:[^a-z]|$)|bearer|one-time-code)/i;

  function isSecretField(el) {
    if (!el) return false;
    if (el.type === 'password') return true;
    const attr = name => (el.getAttribute && el.getAttribute(name)) || '';
    // name/id/autocomplete 在真实 DOM 是 IDL 属性，mock 环境可能只有 attrs；两路都取。
    const hint = [el.name || attr('name'), el.id || attr('id'), attr('aria-label'),
      el.placeholder || attr('placeholder'), el.autocomplete || attr('autocomplete')].join(' ');
    return SECRET_FIELD.test(hint);
  }

  globalThis.__textUtils = { wellFormed, safeSlice, normText, normTextKeepLines, clipText, isSecretField };
})();

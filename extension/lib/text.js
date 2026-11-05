// 文本处理的纯逻辑（Service Worker 侧）。不依赖 chrome，便于单测。
//
// 为什么需要这个模块：三家头部同类产品都栽在同一个坑上——页面文本里的孤立 UTF-16
// 代理（lone surrogate）会让动作成功但 MCP 响应序列化失败（playwright-mcp #1447、
// chrome-devtools-mcp #3215、Stagehand #2345）。中文页面尤其容易触发：emoji、CJK
// 扩展 B 区汉字（如 𠀀）、图标字体的 PUA 字符都是代理对或不可打印码位，任何
// `str.slice(0, n)` 都可能把它们劈成半字符，经 WS 的 UTF-8 编码后变成 U+FFFD 污染输出。
//
// 页面侧（content-scripts）有等价的 content-scripts/text-utils.js：两个 realm 无法共享
// 模块，故各留一份；改动必须同步。

/**
 * 把字符串中的孤立代理替换为 U+FFFD，保证 JSON.stringify / UTF-8 编码不出错。
 * 优先用原生的 toWellFormed（Node 20+ / Chrome 111+），旧运行时退回手工替换。
 */
export function wellFormed(s) {
  if (typeof s !== 'string') return '';
  if (typeof s.toWellFormed === 'function') return s.toWellFormed();
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

/**
 * 码点安全截断：截断后若末尾落在代理对中间（末位是高代理），回退一位。
 * 汉字在 BMP 内不受影响；受影响的是 emoji 与 CJK 扩展 B 区字符。
 */
export function safeSlice(s, max) {
  const str = wellFormed(s);
  if (typeof max !== 'number' || Number.isNaN(max)) return '';
  if (max === Infinity) return str; // 不限制时原样返回，避免静默丢内容
  if (max <= 0) return '';
  if (str.length <= max) return str;
  let end = max;
  const last = str.charCodeAt(end - 1);
  // 末位是高代理（0xD800-0xDBFF）说明代理对被劈开，丢掉这半个
  if (last >= 0xD800 && last <= 0xDBFF) end--;
  return str.slice(0, end);
}

/**
 * 归一化：折叠空白、剔除零宽字符与私用区图标字形。
 *
 * - 零宽空格/连接符（U+200B-200D）、ZWNBSP（U+FEFF）：公众号、富文本编辑器、
 *   防复制站点大量使用，肉眼不可见但会让 find 的 includes 匹配失败（假阴性）。
 *   JS 的 \s 不覆盖 U+200B 与 PUA，必须显式剔除。
 * - 私用区 U+E000-F8FF：iconfont 类图标字体的码位，对模型是不可读噪声且白占 token。
 * - \s 覆盖全角空格 U+3000、NBSP U+00A0，中文排版场景由它统一折叠。
 *
 * find/read_page/recorder 三处的文本比较都必须用同一套归一，否则录制存的值与回放
 * 搜到的值比不上。
 */
export function normText(s) {
  if (typeof s !== 'string') return '';
  return wellFormed(s)
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/[\uE000-\uF8FF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 归一 + 码点安全截断的组合，用于所有「取前 N 字符进输出」的场景 */
export function clipText(s, max) {
  return safeSlice(normText(s), max);
}

/**
 * 保留段落结构的归一：折叠行内空白但保留换行。
 * get_page_text 用这个而不是 normText——中文文章的段落信息全靠换行承载，
 * 把 \n 也折叠成空格会让正文变成一整坨单行文本，模型读起来很费劲。
 * 连续空行压到最多一个（两个 \n），避免排版松散页面浪费 token。
 */
export function normTextKeepLines(s) {
  if (typeof s !== 'string') return '';
  return wellFormed(s)
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/[\uE000-\uF8FF]/g, '')
    .replace(/[^\S\n]+/g, ' ')      // 折叠行内空白（\S 取反即空白，但排除 \n）
    .replace(/ ?\n ?/g, '\n')       // 去掉换行两侧的零散空格
    .replace(/\n{3,}/g, '\n\n')     // 连续空行压到一个
    .trim();
}

/**
 * URL 截断：避开百分号编码中间（%XX 被切成 %X 会让 URL 失效且误导模型），
 * 同样做码点安全处理（IRI 里的中文域名/路径是代理对安全的 BMP 字符，但保险起见）。
 */
export function clipUrl(url, max) {
  const str = wellFormed(String(url ?? ''));
  if (str.length <= max) return str;
  let end = max;
  // 回退出 %XX 序列中间：末两位若构成 % 或 %X 形态，退到 % 之前
  const tail = str.slice(Math.max(0, end - 2), end);
  const pct = tail.lastIndexOf('%');
  if (pct !== -1 && tail.length - pct < 3) end -= tail.length - pct;
  return safeSlice(str.slice(0, end), end);
}

/**
 * 大字符串分块转 base64（UTF-8 字节）。
 * 分块 0x8000 是必需的：String.fromCharCode.apply 一次传几十万元素会栈溢出。
 * 供 network_detail 的响应体落盘（x-file）与 intercept 的 Mock 响应体共用。
 */
export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

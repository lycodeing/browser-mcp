// network 工具的胶水实现：network_list（过滤、失败原因）与 network_detail（头、请求体、响应体）。
// 依赖（chrome、ok、err、ensureCdp、tabBuf）通过参数注入，避免与 background.js 循环引用。
// 响应体不缓存，detail 时才向浏览器取；超长文本截断，二进制不回传，saveTo 时经 x-file 内容项交给 relay 落盘。

import { formatList, formatDetail, formatSize, truncateText, failureReason, redactText, buildContract, buildReplayPlan, safeUrl } from '../lib/network.js';
import { utf8ToBase64 } from '../lib/text.js';

// base64 后需低于 ws 单条 100 MB 上限，取 32 MB 原始字节
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const BODY_GONE = /No data found|evicted from inspector cache/i;
const POST_DATA_KEPT = 8 * 1024;

const base64Bytes = (b64) => Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);

function filterLabel(a) {
  const parts = [];
  if (a.failedOnly) parts.push('failedOnly');
  if (a.method) parts.push(`method:${a.method}`);
  if (a.status) parts.push(`status:${a.status}`);
  if (a.urlPattern) parts.push(`url~${a.urlPattern}`);
  if (a.sinceSeq) parts.push(`since:#${a.sinceSeq}`);
  return parts.join(', ');
}

export function createNetworkTool({ chrome, ok, err, ensureCdp, tabBuf, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const cdp = (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params);

  async function actionList(args) {
    const store = tabBuf(args.tabId).network;
    let res;
    try {
      res = store.query({
        urlPattern: args.urlPattern, method: args.method, status: args.status,
        failedOnly: args.failedOnly, limit: args.limit ?? 100, sinceSeq: args.sinceSeq ?? 0,
      });
    } catch (e) {
      return err(e.message);
    }
    const label = filterLabel(args);
    let text = formatList(res.items, { total: res.total, label });
    if (args.clear) {
      store.clear();
      text += '\n\n(buffer cleared)';
    }
    return ok([{ type: 'text', text }]);
  }
  async function requestSection(tabId, entry, bodyLimit, rawBody = false) {
    if (!entry.hasPostData) return '';
    let data = entry.postData;
    if (data == null || data.length >= POST_DATA_KEPT) {
      try {
        data = (await cdp(tabId, 'Network.getRequestPostData', { requestId: entry.requestId })).postData ?? data;
      } catch { /* 取不到时沿用已缓存的前 8 KB */ }
    }
    if (data == null) return 'Request body: unavailable';
    // 先截断再脱敏：bodyLimit 必须真正约束正则工作量，超长正文不能全量跑 redactText。
    const t = truncateText(data, bodyLimit);
    const shown = rawBody ? t.text : redactText(t.text);
    const note = t.truncated ? `\n  ...truncated, ${t.more} more characters` : '';
    return `Request body (${formatSize(data.length)})\n  ${shown}${note}`;
  }

  async function rawBodies(tabId, entry) {
    let requestBody = entry.postData || '';
    if (entry.hasPostData && (!requestBody || requestBody.length >= POST_DATA_KEPT)) {
      try {
        requestBody = (await cdp(tabId, 'Network.getRequestPostData', { requestId: entry.requestId })).postData || requestBody;
      } catch { /* 已缓存的前 8 KB 仍可用于契约 */ }
    }
    let responseBody = '';
    let responseBodyError = null;
    if (entry.finished && !entry.failed) {
      try {
        const res = await cdp(tabId, 'Network.getResponseBody', { requestId: entry.requestId });
        if (!res.base64Encoded) responseBody = res.body;
        else responseBodyError = 'binary response body omitted';
      } catch (e) {
        responseBodyError = e.message;
      }
    } else if (!entry.finished) responseBodyError = 'request still in flight';
    return { requestBody, responseBody, responseBodyError };
  }

  // 返回 { section, file }：section 为展示文本，file 为需要落盘的 base64（仅 saveTo 时）
  async function responseSection(tabId, entry, { bodyLimit, saveTo, rawBody = false }) {
    if (entry.failed) return { section: `Response body: none (request failed: ${failureReason(entry.failed)})` };
    if (!entry.finished) return { section: 'Response body: not available yet (request still in flight)' };
    if (entry.status >= 300 && entry.status < 400 && !entry.mimeType) {
      return { section: 'Response body: none (redirect)' };
    }
    let res;
    try {
      res = await cdp(tabId, 'Network.getResponseBody', { requestId: entry.requestId });
    } catch (e) {
      const why = BODY_GONE.test(e.message)
        ? 'Response body 已过期：浏览器只在会话内保留响应体，该请求的内容已被回收（或页面未读取过）。'
        : `Response body: failed to read (${redactText(e.message)})`;
      return { section: why };
    }
    const mime = entry.mimeType || 'unknown type';
    const b64 = res.base64Encoded ? res.body : null;
    const size = res.base64Encoded ? base64Bytes(res.body) : new TextEncoder().encode(res.body).length;

    if (saveTo) {
      if (size > MAX_FILE_BYTES) {
        return { section: `Response body (${formatSize(size)}, ${mime}) exceeds the ${formatSize(MAX_FILE_BYTES)} save limit; fetch it in the page with javascript_tool instead.` };
      }
      const output = !rawBody && !res.base64Encoded ? redactText(res.body) : res.body;
      return {
        section: `Response body (${formatSize(size)}, ${mime}): ${rawBody ? 'raw' : 'redacted'} content written to ${saveTo}, not shown here.`,
        file: b64 ?? utf8ToBase64(output),
      };
    }
    if (res.base64Encoded) {
      return { section: `Response body (${formatSize(size)}, ${mime}): binary content not shown; pass saveTo and rawBody:true to keep it.` };
    }
    const t = truncateText(res.body, bodyLimit);
    const output = rawBody ? t.text : redactText(t.text);
    const note = t.truncated ? `\n  ...truncated, ${t.more} more characters; pass saveTo to keep the full body` : '';
    return { section: `Response body (${formatSize(size)}, ${mime})\n  ${output}${note}` };
  }

  async function actionDetail(args) {
    const store = tabBuf(args.tabId).network;
    const entry = store.get(args.seq);
    if (entry === 'evicted') return err(`Request #${args.seq} was evicted from the buffer; only the most recent 1000 requests are kept`);
    if (!entry) return err(`No request #${args.seq} in this tab's buffer`);

    const bodyLimit = args.bodyLimit ?? 20000;
    const reqPart = await requestSection(args.tabId, entry, bodyLimit, args.rawBody === true);
    const { section, file } = await responseSection(args.tabId, entry, { bodyLimit, saveTo: args.saveTo, rawBody: args.rawBody === true });
    const text = formatDetail(entry, { rawHeaders: !!args.rawHeaders, requestBody: reqPart, responseBody: section });
    const content = [{ type: 'text', text }];
    if (file !== undefined) content.push({ type: 'x-file', data: file });
    return ok(content);
  }

  // 两个工具共用 ensureCdp 校验路径：tabId 缺失或非法时返回统一文案
  async function requireCdp(args) {
    if (!Number.isInteger(args.tabId)) return err('tabId required');
    try {
      await ensureCdp(args.tabId);
      return null;
    } catch (e) {
      return err(e.message);
    }
  }

  async function toolNetworkList(args) {
    const bad = await requireCdp(args);
    if (bad) return bad;
    return actionList(args);
  }

  async function toolNetworkDetail(args) {
    if (!Number.isInteger(args.seq)) return err('seq required (the #number shown by network_list)');
    const bad = await requireCdp(args);
    if (bad) return bad;
    return actionDetail(args);
  }

  async function toolNetworkContract(args) {
    if (!Number.isInteger(args.seq)) return err('seq required (the #number shown by network_list)');
    const bad = await requireCdp(args);
    if (bad) return bad;
    const entry = tabBuf(args.tabId).network.get(args.seq);
    if (entry === 'evicted') return err(`Request #${args.seq} was evicted from the buffer`);
    if (!entry) return err(`No request #${args.seq} in this tab's buffer`);
    const bodies = await rawBodies(args.tabId, entry);
    return ok([{ type: 'text', text: JSON.stringify(buildContract(entry, bodies), null, 2) }]);
  }

  async function toolNetworkWait(args) {
    const bad = await requireCdp(args);
    if (bad) return bad;
    if (!args.urlPattern) return err('urlPattern required');
    const store = tabBuf(args.tabId).network;
    const deadline = Date.now() + (args.timeoutMs ?? 15000);
    while (Date.now() <= deadline) {
      const { items } = store.query({
        urlPattern: args.urlPattern, method: args.method,
        sinceSeq: args.sinceSeq ?? 0, limit: 100, finishedOnly: true,
      });
      const finished = items;
      if (finished.length > 1) {
        const candidates = finished.map(item => `#${item.seq} ${item.method} ${safeUrl(item.url)}`).join('\n');
        return err(`Multiple matching requests; narrow urlPattern/method or set sinceSeq:\n${candidates}`);
      }
      if (finished.length === 1) {
        const entry = finished[0];
        const bodies = await rawBodies(args.tabId, entry);
        return ok([{ type: 'text', text: JSON.stringify(buildContract(entry, bodies), null, 2) }]);
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
    }
    return err(`Timed out after ${args.timeoutMs ?? 15000}ms waiting for ${args.method || 'any method'} ${args.urlPattern} since #${args.sinceSeq ?? 0}`);
  }

  async function toolRequestReplay(args) {
    if (!Number.isInteger(args.seq)) return err('seq required');
    const bad = await requireCdp(args);
    if (bad) return bad;
    const entry = tabBuf(args.tabId).network.get(args.seq);
    if (!entry || entry === 'evicted') return err(`Request #${args.seq} is not available`);
    try {
      const tab = await chrome.tabs.get(args.tabId);
      const { requestBody } = await rawBodies(args.tabId, entry);
      const plan = buildReplayPlan({
        entry, requestBody, pageUrl: tab.url,
        allowWrite: args.allowWrite === true, dryRun: args.dryRun !== false,
        overrides: args.overrides || {},
      });
      if (plan.dryRun) return ok([{ type: 'text', text: JSON.stringify(plan, null, 2) }]);
      const expression = `(async () => {
        const response = await fetch(${JSON.stringify(plan.url)}, {
          method: ${JSON.stringify(plan.method)}, headers: ${JSON.stringify(plan.headers)},
          body: ${JSON.stringify(plan.body)}, credentials: 'include', redirect: 'error'
        });
        return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
      })()`;
      const evaluated = await cdp(args.tabId, 'Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true,
      });
      if (evaluated.exceptionDetails) throw new Error(evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text);
      const value = evaluated.result?.value;
      if (!value || typeof value.status !== 'number') throw new Error('Page fetch returned no valid response');
      return ok([{ type: 'text', text: JSON.stringify(buildContract({
        seq: entry.seq, method: plan.method, url: plan.url, status: value.status,
        requestHeaders: plan.headers,
        responseHeaders: value.headers,
      }, { requestBody: plan.body || '', responseBody: value.body }), null, 2) }]);
    } catch (e) {
      return err(`request_replay failed: ${redactText(e.message)}`);
    }
  }

  return { toolNetworkList, toolNetworkDetail, toolNetworkContract, toolNetworkWait, toolRequestReplay, rawBodies };
}

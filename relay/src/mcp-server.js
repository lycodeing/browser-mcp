/**
 * mcp-server.js
 * MCP HTTP server (:3000) — 暴露工具给 ZCode / Claude Code
 */

import express from 'express';
import { promises as fsp } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { invokeTool, sendToExtension, isConnected, getExtensionInfo, reloadExtension, onExtensionRequest } from './bridge.js';
import * as flowsStore from './flows-store.js';
import * as gifComposer from './gif-composer.js';
import {
  lenientNumber as num, lenientBoolean as bool, lenientNumberTuple, lenientNumberArray,
} from './schema-helpers.js';

// 版本单一真源：MCP initialize 握手与 status endpoint 都从这里取，不再各写一份
// 字面量（旧实现三处版本号互相漂移，发布提交漏改 package.json 时对不上号）。
const RELAY_VERSION = createRequire(import.meta.url)('../package.json').version;

// ─── Tool schema helpers ────────────────────────────────────────────────────
// 所有 schema 在模块加载时创建一次，避免每请求重建

const Coordinate = lenientNumberTuple(2).describe('(x, y) pixel coordinates');
const Region = lenientNumberTuple(4).describe('(x0, y0, x1, y1) rectangle');

// tabId 传成 UUID / 短编号是高频错误；describe 会进入客户端看到的工具清单，
// zod 校验失败时只透出第一个 issue 的 message，所以字符串分支也要挂同样的指引
const TABID_GUIDANCE = 'tabId must be the numeric Chrome tab id from tabs_list, e.g. 1924551535 — not a UUID or made-up short number';

// 同一概念在 computer 与拆出的专职工具（screenshot/click/save_pdf）之间共享 describe。
// 旧实现把完整说明只写在 computer 上，专职工具反而简略甚至留空——而模型调用专职工具时
// 看到的正是那份简略版，关键提示（默认值、坐标基准、图片何时不回上下文）全丢了。
const DIALOG_DESC = 'JS dialog policy: auto-accept (default), auto-dismiss, or manual via handle_dialog';
const MAX_DIMENSION_DESC = 'Longest edge of the returned image in px. Default 1280. Image tokens scale with pixel count, so keep it small; coordinates you pass back are in this image\'s pixels';
const SAVE_TO_IMAGE_DESC = 'Absolute local path to save the image; returns the path instead of the full image. When set, the image is dropped from context unless returnImage:true is passed';
const RETURN_IMAGE_DESC = 'With saveTo: false to skip returning image data; explicit true keeps the image in context even when saved to disk';
const COORDINATE_DESC = '(x, y) pixel coordinates; prefer ref when you have one';
const QUALITY_DESC = 'Screenshot quality: preset or 1-100';
const FORMAT_DESC = 'Screenshot format. Default jpeg';
const FULLPAGE_DESC = 'Capture beyond the viewport';

export function lenientTabId() {
  // int().positive()：Chrome tabId 恒为正整数，1.5 或 -3 下发给扩展只会在
  // chrome.tabs.get 处报一句语义不明的错，不如在校验层就挡住并给出同样的指引
  return num(
    z.number({ required_error: TABID_GUIDANCE, invalid_type_error: TABID_GUIDANCE }).int().positive(),
    TABID_GUIDANCE,
  ).describe(TABID_GUIDANCE);
}

// computer 不承载检索/导航/等待类动作；枚举失败消息里直接给出正确替代工具
const COMPUTER_ACTIONS = [
  'left_click', 'right_click', 'double_click', 'triple_click',
  'type', 'key', 'screenshot', 'wait', 'scroll', 'scroll_to',
  'left_click_drag', 'zoom', 'hover',
];
const ACTION_ALIASES = {
  find: 'use the find tool with {query}',
  read_page: 'use the read_page tool',
  get_page_text: 'use the get_page_text tool',
  navigate: 'use the navigate tool with {url}',
  wait_for: 'use the wait_for tool, or action "wait" with duration for a plain sleep',
  form_input: 'use the form_input tool with {ref, value}',
  javascript_tool: 'use the javascript_tool tool with {text}',
  click: 'use the click tool with {ref} or {coordinate}',
  sleep: 'use the sleep tool with {seconds}',
};

const computerActionSchema = z.enum(COMPUTER_ACTIONS, {
  errorMap: (issue, ctx) => {
    if (issue.code === 'invalid_enum_value' && issue.received in ACTION_ALIASES) {
      return { message: `computer does not support action "${issue.received}": ${ACTION_ALIASES[issue.received]}` };
    }
    return { message: ctx.defaultError };
  },
}).describe('Action to perform');

const SCHEMAS = {
  computer: {
    action: computerActionSchema,
    tabId: lenientTabId(),
    coordinate: Coordinate.optional(),
    start_coordinate: Coordinate.optional().describe('Drag start position'),
    region: Region.optional().describe('Region for zoom action [x0,y0,x1,y1]'),
    ref: z.string().optional().describe('Element ref from read_page or find'),
    text: z.string().optional().describe('Text to type or key to press'),
    scroll_direction: z.enum(['up', 'down', 'left', 'right']).optional(),
    scroll_amount: num(z.number().min(1).max(10)).optional(),
    duration: num(z.number().min(0).max(10)).optional().describe('Wait seconds'),
    repeat: num(z.number().min(1).max(100)).optional().describe('Key repeat count'),
    modifiers: z.string().optional().describe('ctrl/shift/alt/cmd combinations'),
    quality: z.union([
      z.enum(['low', 'medium', 'high']),
      num(z.number().int().min(1).max(100)),
    ]).optional().describe('Screenshot quality: preset or 1-100 (screenshot/zoom only)'),
    format: z.enum(['jpeg', 'webp', 'png']).optional().describe('Screenshot format, default jpeg'),
    fullPage: bool().optional().describe('Capture beyond viewport (screenshot only)'),
    maxDimension: num(z.number().int().min(400).max(8000)).optional().describe('Longest edge of the returned image in px, default 1280. Image tokens scale with pixel count, so keep it small; coordinates you pass back are in this image\'s pixels'),
    saveTo: z.string().optional().describe('Absolute local path to save screenshot/PDF; returns path instead of full image on disk. When saveTo is set, image is dropped from context unless returnImage:true is explicitly passed'),
    returnImage: bool().optional().describe('With saveTo: false to skip returning image data; explicit true keeps the image in context even when saved to disk'),
    dialog: z.enum(['accept', 'dismiss', 'manual']).optional()
      .describe('JS dialog policy during this action: auto-accept (default), auto-dismiss, or manual via handle_dialog'),
  },
  // computer 的高频动作拆出的顶层工具：模型直接按工具名调用，省去选 action 的一步
  screenshot: {
    tabId: lenientTabId(),
    format: z.enum(['jpeg', 'webp', 'png']).optional().describe(FORMAT_DESC),
    quality: z.union([z.enum(['low', 'medium', 'high']), num(z.number().int().min(1).max(100))]).optional().describe(QUALITY_DESC),
    fullPage: bool().optional().describe(FULLPAGE_DESC),
    maxDimension: num(z.number().int().min(400).max(8000)).optional().describe(MAX_DIMENSION_DESC),
    saveTo: z.string().optional().describe(SAVE_TO_IMAGE_DESC),
    returnImage: bool().optional().describe(RETURN_IMAGE_DESC),
    region: Region.optional().describe('Region [x0,y0,x1,y1] in screenshot pixels for detail zoom'),
    dialog: z.enum(['accept', 'dismiss', 'manual']).optional().describe(DIALOG_DESC),
  },
  // click 必须给 ref 或 coordinate 之一：两者都 optional 时 zod 表达不了互斥必填。
  // buildMcpServer 把 shape 包成 z.object 后统一挂 refine（SDK 的 tool() 只收 raw shape）
  click: {
    tabId: lenientTabId(),
    ref: z.string().optional().describe('Element ref from read_page or find; prefer over coordinate'),
    coordinate: Coordinate.optional().describe(COORDINATE_DESC + '; in screenshot pixels if no ref'),
    text: z.string().optional().describe('Visible text to click; supports ordinary span/custom controls. Do not combine with ref/coordinate'),
    withinText: z.string().optional().describe('Restrict text click to the smallest ancestor containing this text, e.g. a row or section'),
    exact: bool().optional().default(true).describe('Match the complete visible text. Default true'),
    scope: z.enum(['page', 'visible-dialog']).optional().default('page').describe('Limit text click to a visible dialog/drawer when requested'),
    waitText: z.string().optional().describe('After clicking, wait for this visible text before returning'),
    button: z.enum(['left', 'right', 'middle']).optional().default('left').describe('Mouse button. Default left'),
    double: bool().optional().default(false).describe('Double-click. Default false'),
    triple: bool().optional().default(false).describe('Triple-click. Default false'),
    dialog: z.enum(['accept', 'dismiss', 'manual']).optional(),
  },
  sleep: {
    tabId: lenientTabId(),
    seconds: num(z.number().min(0).max(10)).describe('Wait duration'),
  },
  read_page: {
    tabId: lenientTabId(),
    filter: z.enum(['all', 'interactive']).optional().default('all').describe('interactive: inputs/buttons only. Default all'),
    depth: num(z.number().min(1).max(50)).optional().default(15).describe('Max tree depth. Default 15'),
    max_chars: num(z.number().min(1000).max(200000)).optional().default(50000).describe('Approximate max characters to return to the model. Default 50000'),
    ref_id: z.string().optional().describe('Focus on a specific element subtree'),
  },
  find: {
    tabId: lenientTabId(),
    query: z.string().describe('Keywords matching element text or label'),
    max_results: num(z.number().min(1).max(100)).optional().default(20).describe('Max matches returned. Default 20'),
  },
  form_input: {
    tabId: lenientTabId(),
    ref: z.string().describe('Element ref from read_page or find'),
    value: z.union([z.string(), z.boolean(), z.number()]),
  },
  form_input_multi: {
    tabId: lenientTabId(),
    fields: z.array(z.object({
      ref: z.string().describe('Element ref from read_page or find'),
      value: z.union([z.string(), z.boolean(), z.number()]),
    })).min(1).max(20).describe('Fields to set in order'),
  },
  navigate: {
    tabId: lenientTabId(),
    url: z.string().describe('URL, "back", or "forward"'),
    force: bool().optional().describe('Dismiss unsaved-changes dialogs'),
    dialog: z.enum(['accept', 'dismiss', 'manual']).optional()
      .describe('JS dialog policy during navigation: auto-accept (default), auto-dismiss, or manual'),
  },
  javascript_tool: {
    tabId: lenientTabId(),
    frameId: num(z.number().int().min(0)).optional().describe('Frame to run the code in: 0 = main frame (default), f<id> from read_page output for iframes'),
    text: z.string().min(1).describe('JS code to run (no return statement needed)'),
  },
  get_page_text: {
    tabId: lenientTabId(),
    frameId: num(z.number().int().min(0)).optional().describe('Extract text from this frame only: 0 = main frame (default), f<id> for iframes'),
    allFrames: bool().optional().describe('Merge text from every frame, each section headed by its frame'),
    max_chars: num(z.number().min(1000).max(200000)).optional().default(50000).describe('Approximate max characters to return to the model. Default 50000'),
    start_from_char: num(z.number().int().min(0)).optional().describe('Resume cursor for long pages: pass the next_start_char reported by the previous call (single frame only, not with allFrames)'),
  },
  file_upload: {
    tabId: lenientTabId(),
    paths: z.array(z.string()).min(1).describe('Absolute file paths to upload'),
    ref: z.string().optional().describe('Ref of input[type=file] element; iframes refs like f3.ref_7 work'),
    triggerRef: z.string().optional().describe('Ref of button that opens file picker; iframes refs work too'),
  },
  resize_window: {
    tabId: lenientTabId(),
    width: num(z.number().min(400).max(7680)),
    height: num(z.number().min(300).max(4320)),
  },
  read_console_messages: {
    tabId: lenientTabId(),
    pattern: z.string().optional().describe('Regex filter for message content'),
    onlyErrors: bool().optional().default(false).describe('Only error-level messages. Default false'),
    clear: bool().optional().default(false).describe('Clear the buffer after reading. Default false'),
    limit: num(z.number().min(1).max(1000)).optional().default(100).describe('Max messages returned. Default 100'),
  },
  network_list: {
    tabId: lenientTabId(),
    urlPattern: z.string().optional().describe('Filter by URL substring'),
    method: z.string().optional().describe('HTTP method filter, case-insensitive'),
    status: z.string().optional().describe('"404", "4xx" or "500-599"'),
    failedOnly: bool().optional().default(false).describe('Network failures and HTTP status >= 400. Default false'),
    limit: num(z.number().min(1).max(1000)).optional().default(100).describe('Max entries to return. Default 100'),
    clear: bool().optional().default(false).describe('Clear the buffer after reading (seq is not reset)'),
    sinceSeq: num(z.number().int().min(0)).optional().default(0).describe('Only include requests newer than this sequence number; prevents matching a previous action'),
  },
  network_wait: {
    tabId: lenientTabId(),
    urlPattern: z.string().min(1).describe('URL substring to wait for'),
    method: z.string().optional().describe('HTTP method filter, case-insensitive'),
    sinceSeq: num(z.number().int().min(0)).optional().default(0).describe('Only match requests newer than this sequence number'),
    timeoutMs: num(z.number().int().min(100).max(120000)).optional().default(15000).describe('Max wait in milliseconds'),
  },
  network_contract: {
    tabId: lenientTabId(),
    seq: num(z.number().int().min(1)).describe('Request number from network_list/network_wait'),
  },
  request_replay: {
    tabId: lenientTabId(),
    seq: num(z.number().int().min(1)).describe('Captured request to replay in its current page origin'),
    dryRun: bool().optional().default(true).describe('Preview only by default; false sends the request'),
    allowWrite: bool().optional().default(false).describe('Required with dryRun:false for methods other than GET/HEAD'),
    overrides: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe('Existing request-body fields to replace; URL, cookies and authorization cannot be overridden'),
  },
  network_detail: {
    tabId: lenientTabId(),
    seq: num(z.number().int().min(1)).describe('Request number (#N) from network_list'),
    bodyLimit: num(z.number().int().min(500).max(200000)).optional().default(20000).describe('Max response body characters returned inline; use saveTo for the full body. Default 20000')
      .describe('Max response body characters returned inline'),
    rawHeaders: bool().optional().default(false).describe('Show authorization/cookie header values as-is instead of masked. Default false')
      .describe('Show authorization/cookie header values as-is instead of masked'),
    rawBody: bool().optional().default(false).describe('Return/save unredacted request and response bodies. Default false masks secrets in text bodies'),
    saveTo: z.string().optional().describe('Absolute local path to save the response body; redacted by default (bodies over 256KB keep only the head plus a notice), rawBody:true saves the full original'),
  },
  tabs_list: {
    group: z.string().optional().describe('Filter by group name'),
  },
  tab_create: {
    url: z.string().optional().describe('URL to open, omitted opens about:blank'),
    active: bool().optional().describe('Focus the new tab, default true'),
    group: z.string().min(1).max(40).optional()
      .describe('Group name, found or created in the tab\'s window'),
  },
  tab_workspace: {
    sourceTabId: lenientTabId().describe('Existing tab whose URL/login context should be reused'),
    active: bool().optional().default(true).describe('Focus the new tab. Default true'),
    group: z.string().min(1).max(40).optional().describe('Group for the new automation workspace'),
  },
  inspect_form: {
    tabId: lenientTabId(),
    scope: z.enum(['visible-dialog', 'page']).optional().default('visible-dialog').describe('Inspect visible dialogs/drawers or the whole page'),
    includeValues: bool().optional().default(false).describe('Include non-password field values; password values are never returned'),
    maxFields: num(z.number().int().min(1).max(100)).optional().default(50).describe('Maximum fields per frame'),
  },
  tab_close: {
    tabIds: lenientNumberArray().describe('Target tabs'),
  },
  tab_activate: {
    tabId: lenientTabId(),
  },
  tab_reload: {
    tabId: lenientTabId(),
    bypassCache: bool().optional().describe('Skip the cache'),
  },
  tab_duplicate: {
    tabId: lenientTabId(),
  },
  tab_group: {
    tabIds: lenientNumberArray().describe('Target tabs'),
    group: z.string().min(1).max(40).optional().describe('Group name; omit to ungroup'),
  },
  wait_for: {
    tabId: lenientTabId(),
    condition: z.enum(['element', 'element_gone', 'url', 'network_idle', 'time'])
      .describe('What to wait for'),
    text: z.string().optional().describe('element/element_gone: text to match (same semantics as find)'),
    urlPattern: z.string().optional().describe('url: substring the URL must contain'),
    milliseconds: num(z.number().min(100).max(60000)).optional().describe('time: duration in ms'),
    idleMs: num(z.number().min(300).max(10000)).optional().default(750).describe('network_idle: quiet window'),
    timeoutMs: num(z.number().min(1000).max(120000)).optional().default(15000).describe('Max wait in milliseconds. Default 15000'),
  },
  handle_dialog: {
    tabId: lenientTabId(),
    accept: bool().optional().default(true).describe('true=accept/OK, false=dismiss/cancel. Default true'),
    promptText: z.string().optional().describe('Text for prompt() dialogs'),
  },
  save_pdf: {
    tabId: lenientTabId(),
    saveTo: z.string().describe('Absolute local path to save the PDF'),
    paperFormat: z.enum(['Letter','Legal','Tabloid','Ledger','A0','A1','A2','A3','A4','A5','A6']).optional().default('A4').describe('Paper size. Default A4'),
    landscape: bool().optional().default(false).describe('Landscape orientation. Default false'),
    printBackground: bool().optional().default(true).describe('Print background graphics. Default true'),
    scale: num(z.number().min(0.1).max(2)).optional().default(1).describe('Page scale 0.1-2. Default 1'),
  },
  cookies: {
    action: z.enum(['get', 'set', 'remove', 'clear']).describe('Cookie operation'),
    url: z.string().optional().describe('get/set/remove: URL scope, e.g. https://example.com'),
    domain: z.string().optional().describe('get/clear: filter by domain'),
    name: z.string().optional().describe('get/remove: single cookie name'),
    cookies: z.array(z.object({
      name: z.string(),
      value: z.string(),
      domain: z.string().optional(),
      path: z.string().optional(),
      secure: bool().optional(),
      httpOnly: bool().optional(),
      expirationDate: num().optional(),
    })).optional().describe('set: cookies to write'),
  },
  downloads: {
    action: z.enum(['list', 'wait', 'erase']).describe('Download operation'),
    urlFilter: z.string().optional().describe('Filter by URL substring'),
    downloadId: num().optional().describe('wait/erase: specific download ID'),
    timeoutMs: num(z.number().min(1000).max(600000)).optional().default(120000).describe('Max tracing duration in milliseconds. Default 120000')
      .describe('wait: give up if not complete'),
  },
  performance: {
    tabId: lenientTabId(),
    action: z.enum(['metrics', 'trace_start', 'trace_stop']).describe('metrics: instant snapshot; trace_start/trace_stop: record a trace and get an analysed summary'),
    reload: bool().optional().default(false).describe('trace_start: reload the page (cache bypassed) once tracing begins, to capture load metrics'),
  },
  emulate_device: {
    tabId: lenientTabId(),
    device: z.enum(['iphone-15', 'ipad-air', 'pixel-8']).optional().describe('Device preset: viewport, pixel ratio, touch, user agent'),
    width: num(z.number().int().min(200).max(4000)).optional(),
    height: num(z.number().int().min(200).max(4000)).optional(),
    deviceScaleFactor: num(z.number().min(1).max(5)).optional(),
    mobile: bool().optional(),
    userAgent: z.string().optional().describe('Empty string resets'),
    reset: bool().optional().default(false).describe('Clear all emulation overrides on the tab'),
  },
  emulate_network: {
    tabId: lenientTabId(),
    cpuThrottlingRate: num(z.number().min(1).max(20)).optional().describe('CPU slowdown factor, 1 = off'),
    networkConditions: z.enum(['Offline', 'Slow 3G', 'Fast 3G', 'Fast 4G', 'none']).optional().describe('Network throttling preset, none = off'),
  },
  emulate_geo: {
    tabId: lenientTabId(),
    latitude: num(z.number().min(-90).max(90)).optional().describe('Must be given together with longitude'),
    longitude: num(z.number().min(-180).max(180)).optional().describe('Must be given together with latitude'),
    accuracy: num(z.number().min(0).max(100000)).optional().describe('Meters, default 100'),
    timezone: z.string().optional().describe('IANA name e.g. Asia/Tokyo; empty resets'),
    locale: z.string().optional().describe('e.g. ja-JP; empty resets'),
  },
  storage: {
    action: z.enum(['list', 'get', 'set', 'remove', 'clear', 'idb']).describe('Storage operation'),
    tabId: lenientTabId(),
    area: z.enum(['local', 'session']).optional().describe('list/get/set/remove/clear: which storage, default local'),
    key: z.string().optional().describe('get/set/remove: key'),
    value: z.string().optional().describe('set: value (strings only; JSON.stringify objects first)'),
    maxChars: num(z.number().int().min(100).max(200000)).optional().default(2000).describe('get: max characters of the value returned inline. Default 2000')
      .describe('get: max characters of the value returned inline'),
  },
  intercept_add: {
    tabId: lenientTabId(),
    urlPattern: z.string().min(1).describe('Wildcard pattern matched against the whole URL: * is zero or more characters, ? is exactly one, backslash escapes the next character'),
    action: z.enum(['fail', 'fulfill', 'delay']).describe('fail: abort the request; fulfill: answer with a mock response; delay: hold the request, then let it through'),
    method: z.string().optional().describe('Only match this HTTP method, case-insensitive'),
    errorReason: z.enum([
      'Failed', 'Aborted', 'TimedOut', 'AccessDenied', 'ConnectionClosed', 'ConnectionReset', 'ConnectionRefused',
      'ConnectionAborted', 'ConnectionFailed', 'NameNotResolved', 'InternetDisconnected', 'AddressUnreachable',
      'BlockedByClient', 'BlockedByResponse',
    ]).optional().describe('fail: network error to simulate, default Failed'),
    status: num(z.number().int().min(100).max(599)).optional().describe('fulfill: HTTP status, default 200'),
    headers: z.record(z.string()).optional().describe('fulfill: response headers'),
    body: z.string().optional().describe('fulfill: text response body, up to 1 MB'),
    bodyBase64: z.string().optional().describe('fulfill: binary response body as base64 (e.g. a PNG), up to 1 MB decoded; mutually exclusive with body'),
    delayMs: num(z.number().int().min(1).max(60000)).optional().describe('delay: milliseconds to hold each matching request (required for delay)'),
  },
  intercept_list: {
    tabId: lenientTabId(),
  },
  intercept_remove: {
    tabId: lenientTabId(),
    ruleId: z.string().optional().describe('Rule id from intercept_list; omit to remove all rules and turn interception off'),
  },
  // ─── 录制工具集：录制/回放/管理用户操作流程 ─────────────────────────────────
  // 参数 describe 与其余工具统一用英文（模型消费的 API 表面），代码注释保持中文。
  record_start: {
    tabId: lenientTabId(),
    captureGif: bool().optional().default(true).describe('Capture a screenshot per event for GIF export. Default true'),
    captureNetwork: bool().optional().default(false).describe('Associate captured network requests with recorded steps and save a redacted research report. Default false'),
  },
  record_stop: {
    tabId: lenientTabId(),
    name: z.string().min(1).max(60).optional().describe('Flow name; when given the recording is saved to ~/.browser-mcp/flows/<name>.json. Default: not saved, steps are only returned'),
    saveTo: z.string().optional().describe('Absolute file path: with a name, also copies the flow JSON there; without a name, exports the research report markdown there'),
  },
  record_list: {},
  record_run: {
    tabId: lenientTabId(),
    name: z.string().min(1).describe('Name of the saved flow to replay'),
    strict: bool().optional().default(true).describe('Stop at the first failing step. Default true; false skips failures and continues'),
    stepDelayMs: num(z.number().min(0).max(5000)).optional().default(300).describe('Delay between steps in milliseconds. Default 300, max 5000'),
    variables: z.record(z.string()).optional().describe('Values for {{placeholder}} slots recorded in the flow (e.g. {"password":"…"}). Secrets stay out of the saved flow and are injected only at replay time'),
  },
  record_delete: {
    name: z.string().min(1).describe('Name of the flow to delete'),
  },
  record_export_gif: {
    name: z.string().min(1).describe('Flow name'),
    saveTo: z.string().optional().describe('Absolute destination DIRECTORY (exported as <flow>.gif there). Default: the flows directory, where the original already lives'),
  },
  record_export_json: {
    name: z.string().min(1).describe('Flow name'),
    saveTo: z.string().optional().describe('Absolute destination DIRECTORY (exported as <flow>.json there). Default: the flows directory, where the original already lives'),
  },
  state: {},
};

// ─── Tool descriptions ────────────────────────────────────────────────────────

const DESCRIPTIONS = {
  computer: 'Control the browser with mouse, keyboard, and screenshots. For most flows prefer: read_page → find → form_input → click via ref. Use computer only when you need drag, zoom, hover, or multi-step interactions.',
  screenshot: 'Take a screenshot of the tab viewport. Images are costly in tokens: prefer read_page/find with ref for locating elements, and use screenshot only when visual confirmation is needed. Use saveTo to write to disk and keep context small.',
  click: 'Click an element by ref, coordinate, or exact visible text. withinText scopes text to a row/section and scope:"visible-dialog" to a dialog; ambiguous matches return candidates instead of clicking blindly.',
  sleep: 'Wait for a fixed number of seconds. Prefer wait_for with a condition over blind sleeps.',
  read_page: 'Get accessibility tree of the page. Use filter="interactive" for inputs/buttons only.',
  find: 'Find page elements by keyword. Use exact visible text (e.g. "Submit", "Add to cart").',
  form_input: 'Set a value on a form field (input, select, textarea, contenteditable) by ref.',
  form_input_multi: 'Set multiple form fields in one call. Each item needs a ref (from read_page/find) and a value. Stops at the first failure and reports which field failed.',
  navigate: 'Navigate to a URL, or go "back" / "forward" in history.',
  javascript_tool: 'Execute JavaScript in the page context. Optional frameId targets an iframe (0 = main frame, default); document/location/window then belong to that frame. Return value of the last expression is returned.',
  get_page_text: 'Extract plain text content from the page, prioritising article content. Default: main frame only. frameId extracts one iframe\'s text; allFrames:true merges every frame, each section headed by its frame and capped by max_chars overall.',
  file_upload: 'Upload local files to a page file input. Use ref for visible input[type=file], triggerRef for a button that opens the picker. Iframe refs (e.g. f3.ref_7) work for both.',
  resize_window: 'Resize the browser window.',
  read_console_messages: 'Read buffered browser console messages from a tab.',
  network_list: 'List captured network requests on a tab (only after the debugger is attached). Returns #N, method, status/failure, URL. Use filters to narrow; clear to reset buffer.',
  network_detail: 'Get request/response details by sequence. Text bodies and auth/cookie headers are masked by default; rawHeaders:true reveals headers and rawBody:true reveals/saves body secrets.',
  network_wait: 'Wait for a completed request matching URL/method after sinceSeq and return its redacted JSON contract. Use network_list first to get sinceSeq; multiple matches return candidates instead of guessing.',
  network_contract: 'Return a structured request/response contract for a captured request. Preserves real field names and parameter shapes while masking credentials, MFA secrets and tokens.',
  request_replay: 'Replay a captured request using the current page origin and cookies. Defaults to a redacted dry-run; dryRun:false requires allowWrite:true for non-GET/HEAD. Only existing body fields may be overridden; URL, Cookie and Authorization cannot.',
  tabs_list: 'List all tabs with id, title, URL, window, group, and active marker. Use this to discover valid tabIds.',
  tab_create: 'Open a new tab (optionally with URL and group). active defaults to true; background tabs get throttled. Returns tab id and URL.',
  tab_workspace: 'Open a fresh tab at the source tab URL, optionally grouped, then probe content-script/CDP readiness. The source tab is never closed; recovery guidance is returned when CDP is unavailable. Only the URL is copied: POST-rendered pages and one-time-token links may not reproduce in the new tab.',
  inspect_form: 'Summarize visible dialog/drawer or page fields, switches, select options and actions across frames. Returns refs for direct input/click; password values are never returned.',
  tab_close: 'Close one or more tabs by id.',
  tab_activate: 'Focus a tab and its window.',
  tab_reload: 'Reload a tab, optionally bypassing cache.',
  tab_duplicate: 'Duplicate a tab.',
  tab_group: 'Group tabs by name (creates the group if needed). Omit group to ungroup.',
  wait_for: 'Wait for an element to appear/disappear, URL change, network idle, or a fixed time. Prefer over blind sleeps after navigation.',
  handle_dialog: 'Answer a pending JS dialog (alert/confirm/prompt) left open by dialog:"manual".',
  save_pdf: 'Save the page as PDF to a local file via CDP printToPDF.',
  cookies: 'Read, set, remove, or clear browser cookies for a domain/URL (login-state management).',
  downloads: 'List downloads, wait for a download to complete and get its local path, or erase history entries.',
  performance: 'Inspect page performance. "metrics" returns an instant snapshot (LCP, CLS, INP, FCP, TTFB, JS heap, DOM nodes, listeners, slowest resources). "trace_start" then "trace_stop" records a Chrome trace and returns a summary (long tasks, blocking time, main-thread breakdown, heaviest scripts); use reload:true on trace_start to capture page load. Combine with emulate_network to test under throttling.',
  emulate_device: 'Emulate a device preset or custom viewport/DPR/touch/UA. Overrides stay until reset:true or the debugger detaches.',
  emulate_network: 'Throttle CPU or network on a tab. Use for performance testing under constrained conditions.',
  emulate_geo: 'Override geolocation, timezone, and locale on a tab. Only affects pages that already have location permission.',
  intercept_add: 'Intercept and mock network requests on a tab (CDP Fetch). Add a rule that matches requests by URL wildcard (and optionally method): fail aborts them with a network error, fulfill answers with a mock status/headers/body (text via body, binary via bodyBase64, up to 1 MB), delay holds them for delayMs. The first matching rule wins. Cross-origin mocks get access-control-allow-origin echoed and access-control-allow-credentials added, and CORS preflights are answered automatically. Rules last until intercept_remove, the tab closes, or the debugger detaches (DevTools opened); they survive extension restarts. Mocked requests still show up in network_list as normal responses.',
  intercept_list: 'List the intercept rules on a tab with their hit counts and whether interception is currently active.',
  intercept_remove: 'Remove one intercept rule by id, or all rules on the tab (omit ruleId), which also turns interception off.',
  record_start: 'Start recording user interactions. captureGif:false skips screenshots; captureNetwork:true associates requests with steps and saves a redacted research report with the flow.',
  record_stop: 'Stop recording and return the captured steps. Provide a name to auto-save to ~/.browser-mcp/flows/<name>.json.',
  record_list: 'List all saved recording flows with name, step count, GIF size, and recording time.',
  record_run: 'Replay a saved flow by name. strict:true (default) stops on first failure; stepDelayMs controls delay between steps.',
  record_delete: 'Delete a saved recording flow by name.',
  record_export_gif: 'Export the GIF of a saved flow to a custom path.',
  record_export_json: 'Export the JSON of a saved flow to a custom path.',
  storage: 'Read and write localStorage / sessionStorage of the tab\'s main frame, or summarize IndexedDB. Actions: list (keys with size and a short preview), get (one value, truncated at maxChars), set / remove / clear (writes), idb (read-only summary of databases, object stores and record counts; record contents are never read). Works on the top-level frame\'s origin only, not on iframes; the first line of every result shows the origin. Values are not masked, treat them like cookies.',
  state: 'Get a one-shot snapshot of the current browser state: active tab id/url/title, frame count, pending dialogs, buffered network requests, console error count, active intercept rules. Use this instead of tabs_list when you only need orientation.',
};

// ─── Per-tool timeout (ms) ────────────────────────────────────────────────────
// 轻量操作快速失败，避免卡住整个会话。
// relay 的超时从发出请求起算，包含扩展侧串行队列的排队时间：
// 排队上限 QUEUE_WAIT_MS（写操作按 tabId 先进先出，超过即返回"标签页忙"）。
// 若不把排队窗口加进超时，排队还没轮到 relay 就先报笼统的 timed out。

/** 排队等待上限；排队工具的 relay 超时 = 基础值 + QUEUE_WAIT_MS */
const QUEUE_WAIT_MS = 30000;

/** 基础超时（不含排队等待），工具自身的执行时间预算 */
const BASE_TIMEOUTS = {
  computer: 30000, screenshot: 15000, click: 15000, sleep: 12000,
  form_input: 15000, form_input_multi: 30000, navigate: 30000,
  file_upload: 30000, javascript_tool: 30000,
  network_list: 10000, network_detail: 15000, network_wait: 125000, network_contract: 15000, request_replay: 30000,
  tabs_list: 5000, tab_create: 40000, tab_workspace: 45000, tab_close: 10000,
  tab_activate: 5000, tab_reload: 20000, tab_duplicate: 20000, tab_group: 10000,
  find: 15000, read_page: 15000, get_page_text: 15000, inspect_form: 15000,
  resize_window: 10000, read_console_messages: 10000,
  wait_for: 130000, handle_dialog: 5000, save_pdf: 60000,
  cookies: 10000, downloads: 610000,
  performance: 60000, emulate_device: 10000, emulate_network: 10000, emulate_geo: 10000, storage: 10000,
  intercept_add: 10000, intercept_list: 10000, intercept_remove: 10000,
  record_start: 10000, record_stop: 125000, record_list: 5000,
  record_run: 300000, // 5 分钟，长流程
  record_delete: 5000, record_export_gif: 10000, record_export_json: 5000,
  state: 5000,
};

/** 会进扩展侧串行队列的工具；其超时叠加排队等待，避免排队期间被 relay 判超时 */
const QUEUED_TOOLS = new Set(['computer', 'click', 'form_input', 'form_input_multi', 'navigate', 'file_upload', 'javascript_tool', 'tab_reload', 'storage', 'record_start', 'record_stop', 'record_run', 'request_replay']);

/** 最终生效的超时表 = 基础表 + 排队工具的 QUEUE_WAIT_MS */
export const TOOL_TIMEOUTS = Object.fromEntries(
  Object.entries(BASE_TIMEOUTS).map(([name, ms]) => [name, QUEUED_TOOLS.has(name) ? ms + QUEUE_WAIT_MS : ms]),
);

/** 导出基础表与排队集合供测试与诊断使用（TOOL_TIMEOUTS 是两者的派生物） */
export const BASE_TIMEOUTS_EXPORT = BASE_TIMEOUTS;
export const QUEUED_TOOLS_EXPORT = QUEUED_TOOLS;

// ─── Build a fresh McpServer with all tools registered ──────────────────────────

// raw shape 表达不了的跨字段校验集中在这里：key -> (args) => 错误消息 | null。
// 校验在 handler 内做（SDK 的 tool() 只收 raw shape，收不了带 refine 的 ZodObject），
// 返回 isError 文本与 zod 校验失败的形态一致，模型可直接自纠错。
const SHAPE_REFINEMENTS = {
  // 三种定位方式互斥；文本作用域不能脱离 text 单独生效。
  click: (v) => {
    const methods = [v.ref, v.coordinate, v.text].filter(Boolean).length;
    if (methods !== 1) return 'Provide exactly one of ref, coordinate [x, y], or text';
    if (v.text == null && (v.withinText != null || v.waitText != null || v.scope !== 'page')) return 'withinText/waitText/scope require text';
    return null;
  },
};

// MCP 握手时下发给客户端的服务级指引（S13）。BrowserMCP 的 instructions 只有三行却
// 覆盖了最影响成功率的三个习惯，本实现对齐同一思路：
//   1) 能批量就批量——可预测的多步动作放一次调用，减少往返
//   2) 先读页面再动作——read_page(filter:"interactive") 或 find 拿 ref，ref 比坐标稳
//   3) 导航后必须重读——旧 ref 会定向失效（S1 会给原因），不是重试就能好
const SERVER_INSTRUCTIONS = [
  'Batch predictable actions: put every step you can foresee into one call (form_input_multi, or computer/screenshot sequences) to cut round trips.',
  'Read before acting: use read_page with filter:"interactive" or find to get element refs; refs are more reliable than coordinates and survive re-renders better.',
  'After any navigation or reload, re-run read_page/find: previous refs are invalidated and the error message tells you why.',
].join('\n');

export function buildMcpServer() {
  const server = new McpServer(
    { name: 'browser-mcp', version: RELAY_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  for (const [name, schema] of Object.entries(SCHEMAS)) {
    const refine = SHAPE_REFINEMENTS[name];
    server.tool(name, DESCRIPTIONS[name], schema, async (args) => {
      const refineMsg = refine?.(args);
      if (refineMsg) {
        return {
          content: [{ type: 'text', text: `Error [VALIDATION_ERROR]: ${refineMsg}` }],
          isError: true,
        };
      }
      return relay(name, args);
    });
  }

  return server;
}

// ─── saveTo 落盘：把扩展返回的 image content（截图/PDF）写入本地文件 ─────────

async function saveBase64(saveTo, base64) {
  if (!path.isAbsolute(saveTo)) throw new Error('saveTo must be an absolute path');
  await fsp.mkdir(path.dirname(saveTo), { recursive: true });
  await fsp.writeFile(saveTo, Buffer.from(base64, 'base64'));
  const { size } = await fsp.stat(saveTo);
  return size;
}

function formatSize(n) {
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB`
    : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

// x-file：扩展与 relay 之间的私有内容项（如 network_detail 的完整响应体），
// 仅用于落盘通道，绝不能以原样到达 MCP 客户端。
const X_FILE_TYPE = 'x-file';

/**
 * x-file 落盘：请求带 saveTo 时写入磁盘并替换为路径文本。
 * 不带 saveTo 的 x-file 不算错误（调用方本就没要文件），由 stripXFile 统一剔除。
 * 返回 { result, error }；error 非空时调用方应整包转成 isError 回复。
 */
async function applyXFile(args, result) {
  const saveTo = args?.saveTo;
  let error = null;

  for (let i = 0; i < result.content.length; i++) {
    if (result.content[i].type !== X_FILE_TYPE) continue;
    const base64 = result.content[i].data;
    // 不带 saveTo 的请求本就没要文件，静默剔除即可，不算失败
    if (!saveTo) {
      result.content.splice(i, 1);
      i--;
      continue;
    }
    try {
      const size = await saveBase64(saveTo, base64);
      result.content[i] = { type: 'text', text: `Saved to ${saveTo} (${formatSize(size)})` };
    } catch (e) {
      error = error ?? `Error: failed to save to ${saveTo}: ${e.message}`;
      // 写盘失败也要移除该项，避免 base64 泄漏进上下文
      result.content.splice(i, 1);
      i--;
    }
  }

  return { result, error };
}

async function applySaveTo(args, result) {
  const saveTo = args?.saveTo;
  if (!saveTo || !result?.content) return result;
  const idx = result.content.findIndex((c) => c.type === 'image');
  if (idx === -1) return result;

  try {
    const size = await saveBase64(saveTo, result.content[idx].data);
    // save_pdf 内容体积大且 agent 无法消费，强制移除；截图默认不回图（省 token），
    // 只有显式 returnImage:true 才保留；returnImage:false 与非图 mime 也移除
    const dropImage = !result.content[idx].mimeType?.startsWith('image/')
      || args.returnImage === false
      || (args.saveTo && args.returnImage === undefined);
    if (dropImage) result.content.splice(idx, 1);
    const textItem = result.content.find((c) => c.type === 'text');
    const saved = `Saved to ${saveTo} (${formatSize(size)})`;
    if (textItem) textItem.text = `${textItem.text}\n${saved}`;
    else result.content.unshift({ type: 'text', text: saved });
    return result;
  } catch (e) {
    return {
      content: [
        ...result.content,
        { type: 'text', text: `Error: failed to save to ${saveTo}: ${e.message}` },
      ],
      isError: true,
    };
  }
}

// ─── 超大图自动落盘 ───────────────────────────────────────────────────────────
// base64 图片会整块进入模型上下文。超过阈值（常见于 png / fullPage）时改存临时文件，
// 只回传路径，由 agent 按需读取。

const INLINE_IMAGE_MAX_BYTES = 1_000_000;
const SPILL_DIR = path.join(os.tmpdir(), 'browser-mcp');
const SPILL_MAX_AGE_MS = 60 * 60 * 1000;
// relay 是长驻进程，只在启动时清一次的话，高频截图的会话会持续累积落盘图直到下次重启。
// 改为周期扫描；扫描间隔远大于过期阈值，避免频繁 readdir 的无谓开销。
const SPILL_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png' };

/**
 * 清理 SPILL_DIR 里 mtime 超过 1 小时的落盘图片。
 * 纯节流性质：失败静默，不阻塞也不影响服务。
 */
async function cleanupSpillFiles() {
  try {
    const names = await fsp.readdir(SPILL_DIR);
    const now = Date.now();
    for (const name of names) {
      const file = path.join(SPILL_DIR, name);
      try {
        const st = await fsp.stat(file);
        if (st.mtimeMs < now - SPILL_MAX_AGE_MS) await fsp.unlink(file);
      } catch { /* 单文件失败跳过即可 */ }
    }
  } catch { /* 目录不存在等情况直接放过 */ }
}

/** 周期性清理；unref() 让定时器不阻止进程退出。重复调用不会叠加定时器。 */
let spillCleanupTimer = null;
export function startSpillCleanup() {
  cleanupSpillFiles().catch(() => {});
  if (spillCleanupTimer) return spillCleanupTimer;
  spillCleanupTimer = setInterval(() => { cleanupSpillFiles().catch(() => {}); }, SPILL_CLEANUP_INTERVAL_MS);
  spillCleanupTimer.unref?.();
  return spillCleanupTimer;
}

async function spillLargeImages(result) {
  if (!result?.content) return result;
  for (let i = 0; i < result.content.length; i++) {
    const c = result.content[i];
    if (c.type !== 'image' || !c.mimeType?.startsWith('image/')) continue;
    const bytes = Math.floor(c.data.length * 3 / 4);
    if (bytes <= INLINE_IMAGE_MAX_BYTES) continue;
    // 文件名带随机后缀：`i` 只是 content 数组下标，同一毫秒内的并发调用会撞名，
    // 撞名后 saveBase64 互相覆盖，返回的路径指向另一张图。
    const stamp = `${Date.now()}-${i}-${crypto.randomBytes(4).toString('hex')}`;
    const file = path.join(SPILL_DIR, `shot-${stamp}.${MIME_EXT[c.mimeType] || 'img'}`);
    await saveBase64(file, c.data);
    result.content[i] = {
      type: 'text',
      text: `Image too large to inline (${formatSize(bytes)}); saved to ${file}. `
        + 'Read that file only if needed, or retake with a smaller maxDimension / jpeg / lower quality.',
    };
  }
  return result;
}

// ─── 出站响应总预算（RESPONSE_CAP）────────────────────────────────────────────
// 各工具的 max_chars/maxChars/bodyLimit 只管自己，多 frame 合并 + 多 content 项叠加后
// 整体仍可能超限，而 MCP 客户端有硬性拒收线（Claude Code 约 25K token；按快照约
// 3 chars/token 折算 ≈ 80K 字符）。BrowserMCP 正是按这条拒收线倒推出同样量级的硬上限
// （其响应注释原文："Claude Code refuses MCP results over 25K tokens, and snapshots run
// about 3 characters per token"）。这里是 relay 层的最后一道兜底：超限时把最大的文本项
// 落盘、替换为路径指引，保持信息可获得而不撑爆客户端。
const RESPONSE_CAP_CHARS = 80000;

/**
 * 文本总长超 RESPONSE_CAP_CHARS 时收窄到预算内。策略分两层：
 *  1) 先对「落盘后确实能变短」的长文本项做落盘替换（跳过替换后反而更长的短项——
 *     replacement 是 2000 字符前缀 + 约 230 字符指引，对 ≤2233 的项会不减反增）；
 *  2) 若处理完所有长项仍超（典型：大量中等长度项叠加），直接对整个响应按预算硬截断，
 *     保住首项前 2000 字符 + 一句总指引 + 原始总长，不再逐项落盘——逐项替换在那种
 *     形态下只会让总量越截越大（评审实测 50×2000 处理完仍 111K > 80K）。
 */
async function capResponseText(result) {
  if (!result?.content) return result;
  const texts = result.content
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => c?.type === 'text' && typeof c.text === 'string');
  if (!texts.length) return result;

  const totalOf = () => texts.reduce((n, { c }) => n + c.text.length, 0);
  let total = totalOf();
  if (total <= RESPONSE_CAP_CHARS) return result;

  const GUIDANCE = (file, original) => `\n\n[...truncated: ${original} chars total, `
    + `response exceeded the ${RESPONSE_CAP_CHARS}-char cap. Full text saved to ${file}. `
    + 'Read that file only if needed, or narrow the request (max_chars / bodyLimit / depth / filter).]';
  const HEAD = 2000;
  const REPLACEMENT_OVERHEAD = HEAD + 230; // 指引模板的大致长度

  // 第一层：从最大的项开始，只对"替换后真的更短"的项落盘
  const ordered = [...texts].sort((a, b) => b.c.text.length - a.c.text.length);
  for (const { c } of ordered) {
    if (total <= RESPONSE_CAP_CHARS) break;
    const original = c.text.length;
    // 跳过短项：replacement 比原值还长，处理它只会把总额推得更高
    if (original <= REPLACEMENT_OVERHEAD) continue;
    const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const file = path.join(SPILL_DIR, `text-${stamp}.txt`);
    try {
      await fsp.mkdir(SPILL_DIR, { recursive: true });
      await fsp.writeFile(file, c.text, 'utf8');
    } catch { continue; } // 落盘失败就保留原文，宁可超限也不能丢内容
    const replacement = c.text.slice(0, HEAD) + GUIDANCE(file, original);
    total -= original - replacement.length;
    c.text = replacement;
  }
  if (total <= RESPONSE_CAP_CHARS) return result;

  // 第二层：长项处理后仍超（多为大量中等项叠加），对整个响应硬截断。
  // 保留首项前 2000 字符 + 总指引，其余项清空——信息总量受控，且明确告诉模型去哪读。
  const first = ordered[0]?.c ?? texts[0].c;
  const othersCount = texts.length - 1;
  const originalTotal = totalOf();
  first.text = first.text.slice(0, HEAD)
    + `\n\n[...response hard-truncated to fit the ${RESPONSE_CAP_CHARS}-char cap. `
    + `Original total ${originalTotal} chars across ${texts.length} content block(s). `
    + (othersCount > 0
      ? `${othersCount} more block(s) were dropped. Narrow the request (max_chars / bodyLimit / depth / filter) or read in pages via start_from_char.]`
      : 'Narrow the request (max_chars / bodyLimit / depth / filter).]');
  for (const { c } of texts.slice(1)) c.text = '';
  return result;
}

// ─── 出站内容清洗 ─────────────────────────────────────────────────────────────

/** 丢弃所有残留的 x-file 项：不带 saveTo 或写盘失败的兜底，保证非标准类型不泄漏给客户端 */
function stripXFile(result) {
  if (!result?.content) return result;
  result.content = result.content.filter((c) => c.type !== X_FILE_TYPE);
  return result;
}

// ─── relay() 函数扩展：把 MCP 工具名映射为扩展侧方法 ──────────────────────

const RecordMethod = Object.freeze({
  record_start: 'record/start',
  record_stop: 'record/stop',
  record_run: 'record/run',
});

/** sendToExtension 的错误包装：与 invokeTool 分支的报错形态一致 */
async function invokeMethod(method, args, timeoutMs) {
  try {
    return await sendToExtension(method, args, timeoutMs);
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Error [${err.code || 'TOOL_ERROR'}]: ${err.message}` }],
      isError: true,
    };
  }
}

// ─── Relay helper: call bridge and format MCP response ──────────────────────

async function relay(tool, args) {
  // 录制工具集的本地服务分支：这些操作只涉及 relay 侧的 flows 目录，扩展不参与，
  // 因此必须在连接检查**之前**处理——Chrome 没开时用户仍应能列出、导出、删除流程
  // （排障时最需要）。record_list / record_delete / record_export_* 都走这里。
  try {
    const localOnly = await handleRecordLocal(tool, args);
    if (localOnly) return localOnly;
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Error [${err.code || 'TOOL_ERROR'}]: ${err.message}` }],
      isError: true,
    };
  }

  if (!isConnected()) {
    return {
      content: [{
        type: 'text',
        text: 'Error: No browser extension connected. Install and enable the browser-mcp extension in Chrome.',
      }],
      isError: true,
    };
  }

  // record_* 走专用方法名，其余工具沿用 tools/invoke
  const result = RecordMethod[tool]
    ? await invokeMethod(RecordMethod[tool], args, TOOL_TIMEOUTS[tool] || 60000)
    : await (async () => {
      try {
        return await invokeTool(tool, args, TOOL_TIMEOUTS[tool] || 60000);
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Error [${err.code || 'TOOL_ERROR'}]: ${err.message}` }],
          isError: true,
        };
      }
    })();

  // Extension already returns MCP-formatted content
  if (result && result.content) {
    // 未命名的调研录制也可以只导出报告，不要求先保存成可回放流程。
    if (result.researchReport && args?.saveTo && !result.saveFlow) {
      if (!path.isAbsolute(args.saveTo)) {
        return { content: [{ type: 'text', text: 'Error: saveTo must be an absolute path' }], isError: true };
      }
      try {
        await fsp.mkdir(path.dirname(args.saveTo), { recursive: true });
        await fsp.writeFile(args.saveTo, result.researchReport.markdown, 'utf8');
        result.content.push({ type: 'text', text: `Research report saved to ${args.saveTo}` });
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: failed to save research report: ${e.message}` }], isError: true };
      }
    } else if (result.researchReport && !result.saveFlow) {
      // 无 name 也无 saveTo：报告不能白算丢弃，直接随结果返回（超长由出口链兜底落盘）。
      result.content.push({ type: 'text', text: result.researchReport.markdown });
    }
    // record_stop 保存流程：扩展把 steps（可能含 GIF 帧）带回 relay 落盘
    if (result.saveFlow) {
      try {
        const saved = await saveFlowFromResult(result.saveFlow, args?.saveTo);
        const textItem = result.content.find((c) => c.type === 'text');
        const savedText = `Saved flow "${saved.name}" to ${saved.jsonPath}`
          + (saved.gifPath ? ` (gif: ${saved.gifPath})` : ' (no gif)')
          + (saved.reportPath ? ` (report: ${saved.reportPath})` : '');
        if (textItem) textItem.text += `\n${savedText}`;
        else result.content.push({ type: 'text', text: savedText });
      } catch (e) {
        return {
          content: [...result.content, { type: 'text', text: `Error: failed to save flow: ${e.message}` }],
          isError: true,
        };
      }
    }
    // 出口链：saveTo 落盘 → 大图转路径 → x-file 落盘 → 总预算兜底（超 80K 字符的文本落盘）
    let out = await spillLargeImages(await applySaveTo(args, result));
    const xfile = await applyXFile(args, out);
    if (xfile.error) {
      return {
        content: [...stripXFile(xfile.result).content, { type: 'text', text: xfile.error }],
        isError: true,
      };
    }
    return capResponseText(stripXFile(out));
  }
  // 扩展可能回 {id} 而不带 result（bridge 会 resolve undefined），JSON.stringify(undefined)
  // 返回 undefined 而非字符串，会让 content item 的 text 非字符串、SDK 序列化失败。
  return { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] };
}

/**
 * record_* 的 relay 本地分支：这些操作只涉及 flows 目录，不需要扩展参与。
 * 返回 MCP 响应表示已处理；返回 null 表示继续走扩展通道。
 */
async function handleRecordLocal(tool, args) {
  switch (tool) {
    case 'record_list': {
      const flows = await flowsStore.listFlows();
      const lines = flows.map((f) => {
        const parts = [f.name];
        parts.push(`${f.steps} step${f.steps === 1 ? '' : 's'}`);
        parts.push(f.gifSize ? `gif ${formatSize(f.gifSize)}` : 'no gif');
        // 手改过的坏文件可能带非法 recordedAt：单个条目降级显示，不能拖垮整张列表
        if (f.recordedAt) {
          const ts = Date.parse(f.recordedAt);
          parts.push(Number.isFinite(ts) ? new Date(ts).toISOString() : `recordedAt: ${f.recordedAt} (invalid)`);
        }
        return parts.join(' | ');
      });
      return {
        content: [{
          type: 'text',
          text: flows.length === 0
            ? 'No saved flows. Use record_start / record_stop with a name to create one.'
            : `${flows.length} flow(s):\n${lines.join('\n')}`,
        }],
      };
    }
    case 'record_delete': {
      // 流程数据就在 relay 侧，直接删——不要绕扩展一圈（旧实现扩展回发无 id 的
      // flow/delete，bridge 静默丢弃，用户拿到"已发送删除请求"但文件永远还在）。
      const deleted = await flowsStore.deleteFlow(args.name);
      return {
        content: [{
          type: 'text',
          text: deleted
            ? `Deleted flow "${args.name}" (json + gif removed)`
            : `Flow "${args.name}" not found; nothing deleted`,
        }],
      };
    }
    case 'record_export_gif': {
      const res = await flowsStore.exportFlow(args.name, exportDestDir(args.saveTo), 'gif');
      if (res.exported.length === 0) {
        throw new Error(`Flow "${res.name}" has no GIF (recorded with captureGif:false?)`);
      }
      return { content: [{ type: 'text', text: `GIF exported to ${res.exported[0]}` }] };
    }
    case 'record_export_json': {
      const res = await flowsStore.exportFlow(args.name, exportDestDir(args.saveTo), 'json');
      return { content: [{ type: 'text', text: `JSON exported to ${res.exported[0]}` }] };
    }
    default:
      return null;
  }
}

/**
 * export 的 saveTo 是**目录**：导出文件名始终用流程名（<流程名>.gif / .json），
 * 因为 flows-store 按流程名落盘、无法保留调用方指定的任意文件名。
 * 未指定时导出到 flows 目录本身（那里已有原件，等价于告知用户原件位置），
 * 不再默认写用户主目录——脚本产物散落在 ~ 里对运营用户是困扰。
 * 传入看起来像文件路径的值时明确报错，避免"我给了名字却被忽略"的困惑。
 */
function exportDestDir(saveTo) {
  if (!saveTo) return flowsStore.getFlowsDir();
  if (!path.isAbsolute(saveTo)) throw new Error('saveTo must be an absolute directory path');
  if (saveTo.endsWith('.json') || saveTo.endsWith('.gif')) {
    throw new Error(
      `saveTo must be a directory, not a file path: exported files are always named <flow>.${saveTo.endsWith('.gif') ? 'gif' : 'json'}. `
      + `Pass ${JSON.stringify(path.dirname(saveTo))} instead.`,
    );
  }
  return saveTo;
}

/** record_stop 的 saveFlow 载荷落盘：合成 GIF（帧存在时）+ 写 JSON */
async function saveFlowFromResult(saveFlow, customSaveTo) {
  const { name, flow, frames } = saveFlow;
  if (!name) throw new Error('saveFlow payload missing name');
  if (!flow || !Array.isArray(flow.steps)) throw new Error('saveFlow payload missing steps');

  // GIF 在内存里编码后交给 flowsStore.saveFlow 唯一落盘：旧实现先 composeGif 写一遍
  // 再 readFile 读回，saveFlow 又把同一 buffer 写同一路径，白做一次磁盘往返。
  let gifBuffer = null;
  if (Array.isArray(frames) && frames.length > 0) {
    gifBuffer = await gifComposer.composeGifBuffer(frames);
  }
  const saved = await flowsStore.saveFlow(name, flow, gifBuffer, saveFlow.researchReport ?? null);
  if (customSaveTo) {
    if (!path.isAbsolute(customSaveTo)) throw new Error('saveTo must be an absolute path');
    await fsp.mkdir(path.dirname(customSaveTo), { recursive: true });
    await fsp.copyFile(saved.jsonPath, customSaveTo);
  }
  return saved;
}

// ─── Express app ─────────────────────────────────────────────────────────────

export function startMcpServer(port = 3000) {
  const app = express();
  // 周期性清理过期的 spill 落盘图（超过 1 小时）。relay 是长驻进程，只在启动时清一次
  // 会让高频截图的会话持续累积；失败不影响服务。
  startSpillCleanup();

  // 扩展主动请求：popup 的录制面板不经 relay MCP，直接用 {id, method:'flow/*'} 消息
  // 找 relay 操作 flows 目录，由这里回执。返回形态与 flow/load 一致（裸数据本体），
  // 扩展侧拿到即用，不再包一层 {flows:[...]}（旧形态扩展按数组校验会恒判失败）。
  onExtensionRequest('flow/list', async () => await flowsStore.listFlows());
  onExtensionRequest('flow/load', async ({ name }) => {
    if (!name) throw new Error('flow/load requires params.name');
    return await flowsStore.loadFlow(name);
  });
  // popup 停止录制后落盘：与 MCP record_stop 的 saveFlow 分支共用同一函数
  onExtensionRequest('flow/save', async ({ saveFlow, saveTo }) => {
    if (!saveFlow) throw new Error('flow/save requires params.saveFlow');
    return await saveFlowFromResult(saveFlow, saveTo ?? null);
  });
  onExtensionRequest('flow/delete', async ({ name }) => {
    if (!name) throw new Error('flow/delete requires params.name');
    return { deleted: await flowsStore.deleteFlow(name) };
  });
  // popup 的「导出 GIF/JSON」按钮：返回可直接交给 chrome.downloads 的下载 URL。
  // 二进制不走 WS 消息通道（GIF 可达数 MB，会与录制帧载荷抢同一条连接），
  // 由下面的 /flows 静态路由按需读盘。
  onExtensionRequest('flow/export', async ({ name, kind }) => {
    if (!name) throw new Error('flow/export requires params.name');
    const ext = kind === 'json' ? 'json' : 'gif';
    const safe = flowsStore.sanitizeName(name);
    const file = path.join(flowsStore.getFlowsDir(), `${safe}.${ext}`);
    try {
      await fsp.access(file);
    } catch {
      throw new Error(`Flow "${safe}" has no ${ext.toUpperCase()} to export`
        + (ext === 'gif' ? ' (recorded with captureGif:false?)' : ''));
    }
    return { url: `http://127.0.0.1:${port}/flows/${encodeURIComponent(safe)}.${ext}`, name: safe };
  });
  // intercept_add 的 bodyBase64 上限 1 MB（解码后），base64 后约 1.4 MB，再经 JSON 包装需留余量；
  // 默认 100 KB 会让大二进制 Mock 直接 413。network_detail 的响应体也走同一通道。
  app.use(express.json({ limit: '8mb' }));

  // 流程文件的只读下载路由（popup 的导出 GIF/JSON 用）。
  // 只认 flows 目录下的 <安全名>.gif|.json：文件名经 sanitizeName 白名单化后再比对，
  // 杜绝 ../ 穿越与任意扩展名读取。
  app.get('/flows/:file', async (req, res) => {
    const raw = String(req.params.file || '');
    const ext = raw.endsWith('.gif') ? 'gif' : raw.endsWith('.json') ? 'json' : null;
    if (!ext) return res.status(400).json({ error: 'Only .gif and .json flow files are served' });
    const base = raw.slice(0, -(ext.length + 1));
    const safe = flowsStore.sanitizeName(base);
    // 安全化后与原值不一致，说明带了路径分隔符或危险字符。
    // 比较前两侧都 NFC 规范化：sanitizeName 会剔掉 NFD 形式的组合音符（如 Cafe + ◌́ → Cafe），
    // 而 macOS（HFS+）/部分 Linux 会以 NFD 存文件名——不做规范化的话，URL 里的 NFD 名会被
    // 误判为"含危险字符"而 400，挡住的是合法下载。
    if (!safe || safe.normalize('NFC') !== base.normalize('NFC')) {
      return res.status(400).json({ error: 'Invalid flow name' });
    }
    const file = path.join(flowsStore.getFlowsDir(), `${safe}.${ext}`);
    try {
      await fsp.access(file);
    } catch {
      return res.status(404).json({ error: `Flow file not found: ${safe}.${ext}` });
    }
    res.setHeader('Content-Type', ext === 'gif' ? 'image/gif' : 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(safe)}.${ext}"`);
    res.sendFile(file);
  });

  // Status endpoint
  app.get('/', (_req, res) => {
    const info = getExtensionInfo();
    res.json({
      service: 'browser-mcp-relay',
      version: RELAY_VERSION,
      extension: info,
    });
  });

  // 开发期自助重载扩展：改完 extension/ 下的代码后 POST 这里即可，无需手动点按钮。
  // 返回后扩展会短暂断开再自动重连，稍等片刻即可在新版本上继续调用。
  app.post('/reload', async (_req, res) => {
    try {
      const result = await reloadExtension();
      res.json({ ok: true, result });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // MCP endpoint — stateless: 每次请求创建独立的 server + transport
  // MCP SDK 的 McpServer 不支持复用（connect 后不可再次 connect），必须每请求新建
  app.all('/mcp', async (req, res) => {
    const server = buildMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless 模式
    });

    res.on('close', () => {
      transport.close();
      server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[MCP] Request error:', err.message);
      if (!res.headersSent) {
        res.status(500).json({ error: err.message });
      }
    }
  });

  const server = app.listen(port, '127.0.0.1', () => {
    console.log(`[Relay] MCP HTTP server listening on http://127.0.0.1:${port}/mcp`);
  });

  // 端口被占（常见：上一个 relay 没退干净）时给可操作的指引，而不是抛裸 EADDRINUSE 堆栈
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[Relay] Port ${port} is already in use — another relay is probably still running.`);
      console.error(`  Stop it, or start this one on a different port: MCP_PORT=${port + 1} npm start`);
    } else {
      console.error('[Relay] MCP HTTP server error:', err.message);
    }
  });

  return app;
}

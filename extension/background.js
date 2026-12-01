// background.js — browser-mcp Service Worker
// Connects to local relay via WebSocket and executes CDP tool calls

import { createTabQueue, TabBusyError } from './lib/tab-queue.js';
import { withTimeout } from './lib/timeout.js';
import { normalizeUrl } from './lib/url.js';
import { createTabsTool } from './tools/tabs.js';
import { tabNotFoundMessage } from './lib/tabs.js';
import { createNetworkStore, redactText } from './lib/network.js';
import { createNetworkTool } from './tools/network.js';
import { createNetworkReport } from './tools/network-report.js';
import { createEmulateTools } from './tools/emulate.js';
import { createStorageTool } from './tools/storage.js';
import { createInterceptStore } from './lib/intercept.js';
import { createInterceptTools } from './tools/intercept.js';
import { createPageTools } from './tools/page-tools.js';
import { createComputerTools } from './tools/computer-tools.js';
import {
  parseRef, formatRef, mergeFrameTrees, mergeFindResults, formatFindLines, resolveFrameOffset, toTopPoint,
} from './lib/frames.js';
import { safeSlice, wellFormed, clipUrl } from './lib/text.js';
import { resolveStepVariables } from './lib/replay.js';

// ── Constants ────────────────────────────────────────────────────────────────
const RELAY_URL = 'ws://127.0.0.1:16789';
const RECONNECT_DELAYS = [1000, 2000, 5000, 10000, 30000];
const TOOL_TIMEOUT = 60000;
const tabQueue = createTabQueue({ waitMs: 30000 });

// ── State ────────────────────────────────────────────────────────────────────
let ws = null;
let reconnectAttempt = 0;
let reconnectTimer = null;
let stopped = false;

// tabId -> { console: [], network: [] }
const tabEventBuffers = new Map();
// tabId -> true  (CDP attached + domains enabled)
const cdpReady = new Set();
// tabId -> 'accept' | 'dismiss' | 'manual' (JS dialog policy, set during a tool call)
const dialogModes = new Map();
// tabId -> [{ id, frameId, isDefault, name }]，来自 Runtime.executionContext* 事件；
// 供 javascript_tool 在子 frame 里定位主世界上下文（页面 CSP 会拦 eval，CDP 求值不受限）
const frameContexts = new Map();

// ── WebSocket connection ──────────────────────────────────────────────────────
function connect() {
  if (stopped) return;
  try {
    ws = new WebSocket(RELAY_URL);
  } catch (e) {
    scheduleReconnect(); return;
  }
  ws.onopen = () => {
    console.log('[browser-mcp] Connected to relay');
    reconnectAttempt = 0;
    // announce ourselves
    sendMsg({
      method: 'extensionInfo',
      params: {
        extensionVersion: chrome.runtime.getManifest().version,
        browserType: navigator.userAgent.includes('Edg') ? 'edge' : 'chrome',
        capabilities: ['mcp-tools', 'content-scripts'],
      },
    });
  };
  ws.onmessage = (ev) => handleMessage(ev.data);
  ws.onclose = () => {
    ws = null;
    if (!stopped) scheduleReconnect();
  };
  ws.onerror = () => { ws = null; };
}

function scheduleReconnect() {
  if (reconnectTimer !== null || stopped) return;
  const delay = RECONNECT_DELAYS[Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)];
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
}

function sendMsg(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

// ── CDP helpers ───────────────────────────────────────────────────────────────
// 页面重载（如点击后跳转的登录页）期间 attach 可能被 Chrome 短暂拒绝，
// 报 "Cannot access a chrome-extension:// URL of different extension"，数秒内自行恢复。
const ATTACH_RETRY_DELAYS = [200, 600, 1500];

async function cdpAttachOnce(tabId) {
  try { await chrome.debugger.detach({ tabId }); } catch {}
  await chrome.debugger.attach({ tabId }, '1.3');
  await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
  await chrome.debugger.sendCommand({ tabId }, 'Network.enable');
}

async function cdpAttach(tabId) {
  if (cdpReady.has(tabId)) return;
  let lastErr;
  for (let i = 0; i <= ATTACH_RETRY_DELAYS.length; i++) {
    try {
      await cdpAttachOnce(tabId);
      cdpReady.add(tabId);
      return;
    } catch (e) {
      lastErr = e;
      try { await chrome.debugger.detach({ tabId }); } catch {}
      if (i < ATTACH_RETRY_DELAYS.length) await sleep(ATTACH_RETRY_DELAYS[i]);
    }
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  throw new Error(
    `CDP attach failed after ${ATTACH_RETRY_DELAYS.length + 1} attempts `
    + `(tab ${tabId}, ${tab?.url || 'unknown url'}, status ${tab?.status || 'unknown'}): ${lastErr?.message}. `
    + 'Tools that need the debugger (computer, javascript_tool, read_console_messages, network_list) are unavailable on this tab right now; '
    + 'read_page, find, form_input and get_page_text do not use it and still work. '
    + 'Do not resend the identical call: wait a few seconds, open a fresh tab via tab_create, or navigate again.'
  );
}

async function cdpDetach(tabId) {
  try { await chrome.debugger.detach({ tabId }); } catch {}
  cdpReady.delete(tabId);
}

// chrome.tabs.get 对不存在 id 抛 "No tab with id: N" 且不带任何上下文，
// 调用方（模型）常拿猜测的短编号重试。这里统一包一层：附上当前标签列表与正确获取方式。
async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (e) {
    const tabs = await chrome.tabs.query({}).catch(() => []);
    throw new Error(tabNotFoundMessage(tabId, tabs));
  }
}

async function ensureCdp(tabId) {
  if (cdpReady.has(tabId)) return;
  const tab = await getTab(tabId);
  const url = tab.url || '';
  if (/^(chrome|chrome-extension|devtools|about|edge):/.test(url))
    throw new Error(`Cannot attach CDP to restricted URL: ${url}`);
  await cdpAttach(tabId);
}

// 内容脚本自带幂等守卫，每次调用对所有 frame 注入即可；新出现的 iframe 在下一次调用时被覆盖
async function ensureCs(tabId) {
  await getTab(tabId); // 不存在的 tabId 提前失败并附标签列表，而不是注入报无上下文的错
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    // text-utils 必须排第一：其余 content script 的文本归一与截断都依赖 __textUtils
    files: ['content-scripts/text-utils.js', 'content-scripts/accessibility-tree.js',
            'content-scripts/page-bridge.js', 'content-scripts/frame-link.js',
            'content-scripts/form-value.js', 'content-scripts/research-tools.js', 'content-scripts/recorder.js'],
  });
}

// ── 操作录制 ─────────────────────────────────────────────────────────────────
// content script 无法持有 background 的函数引用，事件经 chrome.runtime.sendMessage
// 上报；跨 frame 时 executeScript 的 results 数组自带注入 frame 的数字 frameId，
// start 时写进各 frame 的 __recorderFrameId，产出带 frameId 的 target 供回放定位。

// tabId -> RecordingSession
const recordingSessions = new Map();

// GIF 帧数上限。所有帧的 base64 会塞进 record_stop 的**单条** WS 响应，每帧 960px
// JPEG 约 1-2MB：不设上限时一次几分钟的录制就能撑出上百 MB 载荷，触发 ws 断连
// 直接丢光整段录制，或在 relay 侧 JSON.parse + RGBA 解码时打出内存尖峰。
// 超限后按 stride 折半抽样（见 thinFrames），保留首尾与全程覆盖而非只留开头。
const MAX_GIF_FRAMES = 60;

/**
 * 帧数超限时折半抽样：保留偶数下标的帧，并把采样步长翻倍，使后续每 stride 个事件
 * 才抓一帧。GIF 的播放节奏完全由每帧的 capturedAt 决定（relay 侧按相邻帧时间差算
 * delay），所以丢中间帧只会让画面跳转更快，不会错乱时间轴。
 * 返回丢弃的帧数。
 */
function thinFrames(session) {
  const frames = session.frames;
  if (frames.length <= MAX_GIF_FRAMES) return 0;
  const kept = frames.filter((_f, i) => i % 2 === 0);
  const dropped = frames.length - kept.length;
  session.frames = kept;
  session.frameStride = (session.frameStride || 1) * 2;
  session.droppedFrames = (session.droppedFrames || 0) + dropped;
  return dropped;
}

// 录制中高亮走 executeScript 注入；captureScreenshot 需要 CDP，先确保已附加。
// stepIndex 必须在调用入口就快照：本函数不被 await（fire-and-forget），若等内部多次
// await（ensureCdp、executeScript、sleep、截图）之后再读 session.steps.length，期间
// 到达的新事件会让帧错标到后面的步骤上。
async function captureGifFrame(tabId, session, record, stepIndex) {
  try {
    await ensureCdp(tabId);
  } catch {
    return; // 受限页面（chrome:// 等）截不了帧，步骤仍然记录
  }
  try {
    if (record.step?.args?.target) {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: (target, type) => {
          // 高亮按 target 里的 cssPath 找元素，找不到就退化到视口左上角的小框
          const el = document.querySelector(target.cssPath || '');
          if (globalThis.__recorder?.injectHighlight) {
            globalThis.__recorder.injectHighlight(el || { left: 8, top: 8, width: 24, height: 24 }, type);
          }
        },
        args: [{ ...record.step.args.target }, record.type === 'input' ? 'input' : 'click'],
      });
      await sleep(100);
    }
    const { data, width, height } = await captureScreenshot(tabId, {
      format: 'jpeg', quality: 70, maxDimension: 960,
    });
    session.frames.push({
      stepIndex,
      dataUrl: `data:image/jpeg;base64,${data}`,
      width, height,
      capturedAt: Date.now(),
    });
    thinFrames(session);
  } catch {
    // 单帧失败不影响录制继续
  }
}

// recorder 上报事件的入口：入 session.steps，captureGif 开启时补帧。
function handleRecorderEvent(tabId, record) {
  const session = recordingSessions.get(tabId);
  if (!session || !record?.step?.tool) return;
  session.steps.push(record.step);
  session.lastEventAt = Date.now();
  // 抽样步长：并发 fire-and-forget 抓帧下用事件序号取模决定是否抓这一帧
  const stride = session.frameStride || 1;
  if (session.captureGif && (session.steps.length - 1) % stride === 0) {
    captureGifFrame(tabId, session, record, session.steps.length - 1);
  }
}

function recordingState(tabId) {
  const session = recordingSessions.get(Number(tabId));
  if (!session) return { isRecording: false, tabId: Number(tabId) };
  return {
    isRecording: true,
    tabId: session.tabId,
    startedAt: session.startedAt,
    stepsCount: session.steps.length,
    framesCount: session.frames.length,
    captureGif: session.captureGif,
    elapsedMs: Date.now() - session.startedAt,
  };
}

// relay 专用 method（record/start 等）与 popup 消息（record:*）共用实现

// 把 recorder 注入并激活到 tab 的 frame（frameIds 省略时为全部 frame），返回激活的 frame 数。
// 首次启动与导航后重注入共用：导航会销毁旧文档的 content script，且 frameId 会重新
// 分配，所以必须重新采集 frame 并逐 frame 写入新的 __recorderFrameId。
async function activateRecorderFrames(tabId, frameIds) {
  const target = frameIds ? { tabId, frameIds } : { tabId, allFrames: true };
  // 每个 frame 注入一个转发 handler：事件 → chrome.runtime.sendMessage → background。
  // executeScript 的注入函数无法携带闭包，但各 frame 注入时 result 带自身 frameId，
  // 先收集再逐 frame 激活，把 frameId 写进 __recorderFrameId（回放定位用）。
  const prepared = await chrome.scripting.executeScript({
    target,
    func: () => {
      if (!globalThis.__recorder) return false;
      if (!globalThis.__recorderPrepared) {
        globalThis.__recorderPrepared = true;
        chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
          if (msg?.type === 'recorder:activate') {
            try {
              globalThis.__recorderFrameId = msg.frameId;
              globalThis.__recorder.start((record) => {
                chrome.runtime.sendMessage({ type: 'recorder:event', tabId: msg.tabId, record });
              });
            } catch { /* start 重复调用时忽略 */ }
            reply({ started: true });
          } else if (msg?.type === 'recorder:ping') {
            reply({ frameId: msg.frameId });
          }
          return false;
        });
      }
      return true;
    },
  });
  const readyFrames = prepared.filter(r => r.result === true);
  // chrome.runtime.sendMessage 从 SW 发不到自己，必须用 chrome.tabs.sendMessage 发到 tab 的 content script
  for (const fr of readyFrames) {
    await chrome.tabs.sendMessage(tabId, {
      type: 'recorder:activate', tabId, frameId: fr.frameId,
    }, { frameId: fr.frameId }).catch(() => {});
  }
  return readyFrames.length;
}

// 录制期间某个 frame 加载完成：新文档里没有 content script，recorder 已随旧文档销毁，
// 必须补注入四个脚本再激活，否则跳转后的操作全部录不到（用户无感知）。
// 逐 frame 处理即可覆盖两种情形：主框架导航（frameId 0）与录制中新出现的 iframe。
async function reinjectRecorder(tabId, frameId) {
  if (!recordingSessions.has(tabId)) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: ['content-scripts/text-utils.js', 'content-scripts/accessibility-tree.js',
              'content-scripts/page-bridge.js', 'content-scripts/frame-link.js',
              'content-scripts/form-value.js', 'content-scripts/recorder.js'],
    });
    await activateRecorderFrames(tabId, [frameId]);
  } catch { /* 受限页面（chrome:// 等）或 frame 已销毁，忽略 */ }
}

async function toolRecordStart(args) {
  const tabId = args?.tabId;
  if (!Number.isInteger(tabId)) return err('tabId is required');
  if (recordingSessions.has(tabId)) return err(`Already recording tab ${tabId}; call record_stop first`);
  await ensureCs(tabId);
  if (args.captureNetwork) {
    await ensureCdp(tabId);
    tabBuf(tabId).network.clear();
  }
  const session = {
    tabId,
    startedAt: Date.now(),
    steps: [],
    frames: [],
    captureGif: args.captureGif !== false,
    captureNetwork: args.captureNetwork === true,
    lastEventAt: Date.now(),
    // GIF 帧抽样：stride=1 表示每个事件都抓帧；超限后 thinFrames 会翻倍
    frameStride: 1,
    droppedFrames: 0,
  };
  recordingSessions.set(tabId, session);
  let frameCount = 0;
  try {
    frameCount = await activateRecorderFrames(tabId);
    if (!frameCount) throw new Error('recorder content script not present in any frame');
  } catch (e) {
    recordingSessions.delete(tabId);
    return err(`Failed to start recording: ${e.message}`);
  }
  const gif = session.captureGif ? ', GIF frame capture on' : '';
  const network = session.captureNetwork ? ', network research report on' : '';
  return ok([{ type: 'text', text: `Recording started on tab ${tabId} (${frameCount} frame(s)${gif}${network})` }]);
}

async function toolRecordStop(args) {
  const tabId = args?.tabId;
  if (!Number.isInteger(tabId)) return err('tabId is required');
  const session = recordingSessions.get(tabId);
  if (!session) return err(`No recording in progress on tab ${tabId}`);
  recordingSessions.delete(tabId);
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => { globalThis.__recorder?.stop(); },
    });
  } catch { /* 页面可能已导航，忽略 */ }

  const steps = session.steps;
  const flow = {
    version: 1,
    recordedAt: new Date(session.startedAt).toISOString(),
    steps,
  };
  // 抓帧是 fire-and-forget 并发进行的，push 顺序可能与时间顺序不一致；relay 侧
  // frameDelay 按相邻帧的 capturedAt 差值算播放时长，乱序会让它退化成固定上限间隔。
  const frames = [...session.frames].sort((a, b) => (a.capturedAt || 0) - (b.capturedAt || 0));
  const lines = steps.map((s, i) => `${i + 1}. [${s.tool}] ${s.note || ''}`);
  const gif = frames.length ? `, ${frames.length} frames` : '';
  // 帧数超限抽样丢弃时必须告知，不能让用户以为 GIF 覆盖了全部操作
  const dropped = session.droppedFrames
    ? ` (GIF frames sampled: ${session.droppedFrames} dropped to stay under ${MAX_GIF_FRAMES} frames)`
    : '';
  const result = ok([{
    type: 'text',
    text: `Recording stopped: ${steps.length} step(s)${gif}${dropped}\n\n${lines.join('\n') || '(no steps)'}\n\n${JSON.stringify(steps)}`,
  }]);

  if (session.captureNetwork) {
    try {
      result.researchReport = await createNetworkReport({
        store: tabBuf(tabId).network, steps, recordedAt: flow.recordedAt,
        getBodies: entry => networkRawBodies(tabId, entry),
        waitForIdle: () => toolWaitFor({ tabId, condition: 'network_idle', idleMs: 300, timeoutMs: 5000 }),
      });
      result.content.push({ type: 'text', text: 'Redacted network research report generated' });
    } catch (e) {
      result.content.push({ type: 'text', text: `Network report failed: ${redactText(e.message)}; recorded steps are preserved` });
    }
  }

  if (args.name) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return err(`Relay not connected; cannot save flow "${args.name}". Steps are included above.`);
    }
    const saveFlow = {
      name: args.name,
      flow,
      ...(result.researchReport ? { researchReport: result.researchReport } : {}),
      frames: frames.map(({ stepIndex, dataUrl, width, height, capturedAt }) =>
        ({ stepIndex, dataUrl, width, height, capturedAt })),
    };
    // 落盘由调用方完成，扩展这里只把载荷交出去：
    // - MCP 路径：relay 读 result.saveFlow 后自行落盘（见 relay 的 relay() 函数）
    // - popup 路径：popupRecordStop 适配器 await flow/save 拿真实回执
    // 旧实现在这里 fire-and-forget 发一条 flow/save，但 relay 侧当时没有 handler，
    // popup 停止录制永远不落盘、却仍显示"已保存"。
    result.content.push({ type: 'text', text: `Saving flow "${args.name}" to relay (~/.browser-mcp/flows/)` });
    result.saveFlow = saveFlow;
  }
  return result;
}

// 从 relay 拉流程列表。relay 现在直接回裸数组；兼容旧的 {flows:[...]} 包装形态，
// 避免扩展与 relay 版本错配时整张列表不可用。
async function fetchFlows() {
  const res = await requestFromRelay('flow/list', {}, 5000);
  const flows = Array.isArray(res) ? res : (Array.isArray(res?.flows) ? res.flows : null);
  if (!flows) throw new Error('Relay returned no flow list');
  return flows;
}

async function toolRecordList() {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return err('Relay not connected; record_list needs the relay (flows live on the relay side)');
  }
  let flows;
  try {
    flows = await fetchFlows();
  } catch (e) {
    return err(e.message);
  }
  const lines = flows.map(f =>
    `${f.name} | ${f.steps} step(s)${f.gifSize ? ` | gif ${(f.gifSize / 1024).toFixed(0)}KB` : ''}${f.recordedAt ? ` | ${f.recordedAt}` : ''}`);
  return ok([{ type: 'text', text: flows.length ? `${flows.length} flow(s):\n${lines.join('\n')}` : 'No saved flows' }]);
}

async function toolRecordRun(args) {
  const { tabId, name, strict = true, stepDelayMs = 300, variables } = args || {};
  if (!Number.isInteger(tabId)) return err('tabId is required');
  if (!name) return err('name is required');
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return err('Relay not connected; record_run loads the flow JSON from the relay');
  }
  let flow;
  try {
    flow = await requestFromRelay('flow/load', { name }, 10000);
  } catch (e) {
    return err(e.message);
  }
  if (!flow) return err(`Relay did not return flow "${name}" (missing or relay offline)`);
  const steps = Array.isArray(flow.steps) ? flow.steps : null;
  if (!steps?.length) return err(`Flow "${name}" has no steps`);

  const results = [];
  // 协作式取消：withTimeout 只能 reject 外层 promise，被超时的任务本身无法取消
  // （lib/timeout.js 明确声明的限制），回放循环会在后台继续跑，与后续排队到同一 tab 的
  // 写操作并发踩踏。这里用同一份超时预算算出 deadline，留 2s 余量在超时前主动收口，
  // 让"超时"变成一次明确的失败报告而不是无声的僵尸循环。
  const budget = EXT_TOOL_TIMEOUTS.record_run ?? 300000;
  const deadline = Date.now() + Math.max(budget - 2000, 1000);
  for (let i = 0; i < steps.length; i++) {
    if (Date.now() > deadline) {
      results.push(`step ${i + 1}/${steps.length} (${steps[i].tool}): aborted — replay budget ${budget}ms exhausted`);
      return err(`Replay of "${name}" aborted at step ${i + 1}/${steps.length}: exceeded the ${budget}ms replay budget.\n${results.join('\n')}`);
    }
    const step = steps[i];
    let outcome;
    try {
      outcome = await replayStep(tabId, step, strict, variables);
    } catch (e) {
      if (strict) {
        return err(`Step ${i + 1}/${steps.length} (${step.note || step.tool}) failed: ${e.message}`);
      }
      results.push(`step ${i + 1} (${step.tool}): skipped — ${e.message}`);
      continue;
    }
    if (outcome?.skipped) results.push(`step ${i + 1} (${step.tool}): skipped — ${outcome.reason}`);
    else results.push(`step ${i + 1} (${step.tool}): ${step.note || 'ok'}`);
    if (i < steps.length - 1) await sleep(Math.min(stepDelayMs, 5000));
  }
  return ok([{ type: 'text', text: `Replayed "${name}" on tab ${tabId}: ${steps.length} step(s)\n${results.join('\n')}` }]);
}

// 单步回放；strict=false 时失败返回 { skipped, reason }，strict=true 抛错（附候选）
// S15 自愈：定位失败时重新读一次页面快照再试（Stagehand 的 selfHeal 思路）。
// 场景：页面刚导航/异步渲染完，元素此刻才出现；或录制时的 target 文本在 DOM 里
// 因框架重渲染变了周围结构。重新 read_page 让 a11y 树重建、ref 重新分配，再走一遍
// 四级兜底往往就能命中。只重试一次——反复重试既拖慢回放，也掩盖真正的选择器失配。
async function findElementByTargetWithHeal(tabId, target) {
  const first = await findElementByTarget(tabId, target);
  if (!first.error) return first;
  try {
    // 重新注入内容脚本并生成一次快照：让 accessibility-tree 的 ref 表与页面状态对齐
    await ensureCs(tabId);
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => globalThis.__accessibilityTree?.generate?.('all', 15, 20000, null),
    }).catch(() => {});
    const healed = await findElementByTarget(tabId, target);
    if (!healed.error) return { ...healed, healed: true };
    // 两次都失败：保留第一次的原因（更贴近录制时的状态），并注明已重试
    return { error: `${first.error} (retried after a fresh snapshot; still not found)` };
  } catch {
    return first;
  }
}

async function replayStep(tabId, step, strict, variables) {
  const args = step.args || {};
  // 回放执行的统一出口：工具的失败以 {content, isError:true} 对象返回而非抛出，
  // 旧实现用 void(await ...) 丢弃返回值，导致 ref 在"定位成功→真正执行"之间失效、
  // CDP 坐标解析失败、表单写入失败等全部被记成成功步骤——strict 也拦不住
  // （它只在 replayStep 抛出时才中断，而这些路径不抛）。
  // 这里统一把错误对象翻译成 strict 的抛出或非 strict 的 skipped。
  const runTool = async (label, promise) => {
    const res = await promise;
    if (res && res.isError) {
      const msg = (res.content || []).map((c) => c?.text || '').join('\n').replace(/^Error:\s*/, '') || `${label} failed`;
      if (strict) throw new Error(msg);
      return { skipped: true, reason: msg };
    }
    return undefined;
  };
  switch (step.tool) {
    case 'navigate':
      return runTool('navigate', toolNavigate({ tabId, url: args.url }));
    case 'wait_for':
      return runTool('wait_for', toolWaitFor({ tabId, ...args }));
    case 'downloads':
      return runTool('downloads', toolDownloads({ ...args }));
    case 'key':
      return runTool('key', toolComputer({ tabId, action: 'key', text: args.key }));
    case 'click': {
      const found = await findElementByTargetWithHeal(tabId, args.target);
      if (found.error) {
        const msg = `target not found: ${describeTarget(args.target)} — ${found.error}`;
        if (strict) throw new Error(msg);
        return { skipped: true, reason: msg };
      }
      return runTool('click', toolClick({ tabId, ref: found.ref }));
    }
    case 'form_input': {
      const found = await findElementByTargetWithHeal(tabId, args.target);
      if (found.error) {
        const msg = `target not found: ${describeTarget(args.target)} — ${found.error}`;
        if (strict) throw new Error(msg);
        return { skipped: true, reason: msg };
      }
      // S16：解析 {{var}} 占位符（密码等）。缺参数时明确报缺哪个变量，而不是把
      // 占位符原样填进输入框（那样会静默写错值，比报错难查得多）。
      const resolved = resolveStepVariables(args.value, variables);
      if (resolved.missing.length) {
        const msg = `missing variable(s) for this step: ${resolved.missing.map((n) => `{{${n}}}`).join(', ')}. `
          + 'Pass them via record_run variables, e.g. {"password":"…"}';
        if (strict) throw new Error(msg);
        return { skipped: true, reason: msg };
      }
      return runTool('form_input', toolFormInput({ tabId, ref: found.ref, value: resolved.value }));
    }
    default:
      return { skipped: true, reason: `unknown tool "${step.tool}"` };
  }
}

function describeTarget(target) {
  if (!target) return '(no target)';
  const parts = [];
  if (target.text) parts.push(`text="${target.text}"`);
  if (target.ariaLabel) parts.push(`aria="${target.ariaLabel}"`);
  if (target.placeholder) parts.push(`placeholder="${target.placeholder}"`);
  if (target.role) parts.push(`role=${target.role}`);
  if (target.tag) parts.push(`tag=${target.tag}`);
  if (target.cssPath) parts.push(`css=${target.cssPath}`);
  if (target.frameId) parts.push(`frame=f${target.frameId}`);
  return parts.join(' ') || safeSlice(JSON.stringify(target), 120);
}


// target 多路兜底定位：text → aria/placeholder → role+tag → cssPath。
// frameId 只作为**软偏好**（同分时优先），不做硬过滤：录制时写入的是当次会话的数字
// frameId，回放时页面重新导航后 chrome.scripting 会重新分配 frameId，硬过滤会把
// 同 URL iframe 里的正确匹配滤掉，导致回放整步失败。
const TARGET_TEXT_CAP = 100; // 与 recorder.js / page-bridge.js 的截断上限一致
// 命中在录制 frame 里时加 1 分偏好，使同分候选优先取原 frame 的元素
const frameBonus = (prefFrame, frameId) => (prefFrame !== null && frameId === prefFrame ? 1 : 0);

async function findElementByTarget(tabId, target) {
  if (!target) return { error: 'empty target' };
  await ensureCs(tabId);
  const prefFrame = Number.isInteger(target.frameId) && target.frameId > 0 ? target.frameId : null;

  if (target.text) {
    const perFrame = await searchAllFrames(tabId, target.text, 20);
    const want = target.text.slice(0, TARGET_TEXT_CAP);
    let best = null;
    for (const f of perFrame) {
      for (const it of f.items) {
        // 双侧同长度截断后比较：录制侧与搜索侧的截断上限即使漂移也不至于整级失效
        if ((it.text || '').slice(0, TARGET_TEXT_CAP) !== want) continue;
        const rank = it.score + frameBonus(prefFrame, f.frameId);
        if (!best || rank > best.rank) best = { ...it, frameId: f.frameId, rank };
      }
    }
    if (best) return { ref: formatRef(best.frameId, best.ref) };
  }

  if (target.ariaLabel || target.placeholder) {
    const found = await findByAria(tabId, target, prefFrame);
    if (found) return found;
  }

  if (target.role && target.tag) {
    const found = await findByAria(tabId, target, prefFrame);
    if (found) return found;
  }

  if (target.cssPath) {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (cssPath) => {
        const el = document.querySelector(cssPath);
        if (!el) return null;
        const tree = globalThis.__accessibilityTree;
        return tree ? { ref: tree.getOrAssignRef(el) } : null;
      },
      args: [target.cssPath],
    }).catch(() => []);
    const hits = results.filter(r => r.result);
    // 优先取录制 frame 里的命中；frameId 变了就退回任意命中，好过整步失败
    const hit = hits.find(r => r.frameId === prefFrame) || hits[0];
    if (hit) return { ref: formatRef(hit.frameId, hit.result.ref) };
  }

  // 全部落空：带出最近候选供报错展示
  let candidates = [];
  if (target.text) {
    const perFrame = await searchAllFrames(tabId, target.text, 5);
    candidates = perFrame.flatMap(f => f.items).slice(0, 5).map(c => `"${c.text}" (score ${c.score})`);
  }
  return {
    error: candidates.length
      ? `closest candidates: ${candidates.join(', ')}`
      : 'no matching element in any strategy',
    candidates,
  };
}

// aria-label / placeholder / role+tag 匹配：遍历可交互元素，属性值归一空白后比较。
// prefFrame 为软偏好（同分优先），不限制搜索范围——见 findElementByTarget 的说明。
async function findByAria(tabId, target, prefFrame) {
  const attr = {};
  // 录制侧的属性值被截断到 TARGET_TEXT_CAP，比较前必须同样截断页面属性值，
  // 否则超过上限的长 aria-label/placeholder 永远比不上（旧实现的第二处口径不一致）。
  if (target.ariaLabel) attr.ariaLabel = String(target.ariaLabel).slice(0, TARGET_TEXT_CAP);
  if (target.placeholder) attr.placeholder = String(target.placeholder).slice(0, TARGET_TEXT_CAP);
  if (target.role) attr.role = target.role;
  if (target.tag) attr.tag = target.tag;
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (a, cap) => {
      // 归一口径必须与录制侧（recorder.js 的 clip = __textUtils.normText + safeSlice）
      // 完全一致：剔零宽字符/PUA、折叠空白、码点安全截断。旧的仅折叠空白实现会让
      // 含零宽字符的 aria-label（公众号、防复制站点常见）在回放时比不上。
      const T = globalThis.__textUtils;
      const clip = (s, n) => T
        ? T.safeSlice(T.normText(s), n)
        : (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
      const matches = (el) => {
        if (a.ariaLabel && clip(el.getAttribute('aria-label') || el.getAttribute('title'), cap) !== a.ariaLabel) return false;
        if (a.placeholder && clip(el.getAttribute('placeholder'), cap) !== a.placeholder) return false;
        const role = el.getAttribute('role') || el.tagName.toLowerCase();
        if (a.role) {
          const normRole = T ? T.normText(role) : role.trim();
          if (normRole !== a.role) return false;
        }
        if (a.tag && el.tagName.toLowerCase() !== a.tag) return false;
        return true;
      };
      const tree = globalThis.__accessibilityTree;
      if (!tree) return null;
      for (const el of document.querySelectorAll('a,button,input,select,textarea,[role]')) {
        if (!matches(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        return { ref: tree.getOrAssignRef(el) };
      }
      return null;
    },
    args: [attr, TARGET_TEXT_CAP],
  }).catch(() => []);
  const hits = results.filter(r => r.result);
  // 优先取录制 frame 里的命中；frameId 变了就退回任意命中
  const hit = hits.find(r => r.frameId === prefFrame) || hits[0];
  return hit ? { ref: formatRef(hit.frameId, hit.result.ref) } : null;
}

async function toolRecordDelete(args) {
  const name = args?.name;
  if (!name) return err('name is required');
  if (!ws || ws.readyState !== WebSocket.OPEN) return err('Relay not connected; record_delete needs the relay');
  // 必须等 relay 回执再报结果：旧的 sendMsg fire-and-forget 无论删没删都返回
  // "已发送删除请求"，而 relay 侧根本没有 flow/delete handler，文件永远还在。
  let res;
  try {
    res = await requestFromRelay('flow/delete', { name }, 5000);
  } catch (e) {
    return err(`Failed to delete flow "${name}": ${e.message}`);
  }
  if (!res?.deleted) return ok([{ type: 'text', text: `Flow "${name}" not found; nothing deleted` }]);
  return ok([{ type: 'text', text: `Deleted flow "${name}"` }]);
}

// popup 的「导出」按钮：向 relay 要一个只读下载 URL，再交给 chrome.downloads。
// GIF 二进制不走 WS 消息通道（数 MB 会与录制帧载荷抢同一条连接）。
// 注意这里必须是普通函数（工厂）：写成 async 会返回 Promise 而非 handler。
function toolRecordExport(kind) {
  return async (args) => {
    const name = args?.name;
    if (!name) return err('name is required');
    if (!ws || ws.readyState !== WebSocket.OPEN) return err(`Relay not connected; the ${kind} lives on the relay`);
    let res;
    try {
      res = await requestFromRelay('flow/export', { name, kind }, 10000);
    } catch (e) {
      return err(`Failed to export ${kind} for "${name}": ${e.message}`);
    }
    if (!res?.url) return err(`Relay returned no download URL for "${name}"`);
    const result = ok([{ type: 'text', text: `${kind.toUpperCase()} for "${name}" ready at ${res.url}` }]);
    result.downloadUrl = res.url; // popup 用这个字段触发下载
    return result;
  };
}

const toolRecordExportGif = toolRecordExport('gif');
const toolRecordExportJson = toolRecordExport('json');

// 取消录制：停表并丢弃已录步骤，与 record_stop 的区别是绝不落盘。
async function toolRecordCancel(args) {
  const tabId = args?.tabId;
  if (!Number.isInteger(tabId)) return err('tabId is required');
  const session = recordingSessions.get(tabId);
  if (!session) return err(`No recording in progress on tab ${tabId}`);
  const discarded = session.steps.length;
  recordingSessions.delete(tabId);
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => { globalThis.__recorder?.stop(); },
    });
  } catch { /* 页面可能已导航，忽略 */ }
  return ok([{ type: 'text', text: `Recording cancelled on tab ${tabId} (${discarded} step(s) discarded)` }]);
}

const refNotFound = (refStr) => parseRef(refStr)?.frameId
  ? `Element not found: ${refStr}. The frame may have navigated; run read_page or find again.`
  : `Element not found: ${refStr}`;

// ref 失效原因 → 可操作提示（S1）。页面侧 explainRefFailure 给出原因，
// 这里翻译成模型能直接执行的动作，而不是笼统的 "Element not found"——
// 参考 nanobrowser 的「失效带原因」。原因缺省时退回通用文案。
const REF_FAILURE_HINTS = {
  'detached': 'the element was removed from the page (navigation or a UI re-render); run read_page or find again to get current refs',
  'gc-collected': 'the element is no longer retained by the page; run read_page or find again',
  'never-assigned': 'this ref was never assigned in the current page session (it may come from an earlier snapshot after navigation); run read_page or find again',
};

/** 把页面侧解释出的失效原因拼成完整错误文案 */
function refFailureMessage(refStr, reason) {
  const hint = REF_FAILURE_HINTS[reason];
  return hint ? `Element not found: ${refStr} — ${hint}.` : refNotFound(refStr);
}

// 在 ref 所属的 frame 里执行；frame 已不存在时返回 undefined
async function runInRefFrame(tabId, parsed, func, args) {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [parsed.frameId] }, func, args,
    });
    return r?.result;
  } catch {
    return undefined;
  }
}

/**
 * 解析 ref 当前的失效原因（S1）：在 ref 所属 frame 里问 accessibility-tree。
 * 返回 null 表示 ref 有效，否则返回 detached/gc-collected/never-assigned。
 * 拿不到原因（frame 不在、脚本未注入）时返回 null，由调用方的通用文案兜底。
 */
async function explainRefFailure(tabId, refStr) {
  const parsed = parseRef(refStr);
  if (!parsed) return null;
  try {
    return await runInRefFrame(tabId, parsed,
      (r) => globalThis.__accessibilityTree?.explainRefFailure?.(r) ?? null,
      [parsed.ref]) ?? null;
  } catch {
    return null;
  }
}

// 所有 frame 先握手再采集：父 frame 的 children 要等子 frame 的 hello 到达后才完整
async function collectFrameInfos(tabId) {
  const target = { tabId, allFrames: true };
  await chrome.scripting.executeScript({
    target, func: async () => { await globalThis.__frameLink?.link(); },
  });
  const results = await chrome.scripting.executeScript({
    target, func: () => globalThis.__frameLink?.collect() ?? null,
  });
  return results.filter((r) => r.result).map((r) => ({ ...r.result, frameId: r.frameId }));
}

async function searchAllFrames(tabId, query, max) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (q, m) => globalThis.__pageBridge?.searchElements(q, m) ?? [],
    args: [query, max],
  });
  return results.map((r) => ({ frameId: r.frameId, items: r.result || [] }));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function tabBuf(tabId) {
  if (!tabEventBuffers.has(tabId)) tabEventBuffers.set(tabId, { console: [], network: createNetworkStore({ capacity: 1000 }), dialogs: [] });
  const buf = tabEventBuffers.get(tabId);
  if (!buf.dialogs) buf.dialogs = [];
  return buf;
}

// ── JS dialog policy ─────────────────────────────────────────────────────────
// 工具调用期间设置策略（默认 accept 防止弹窗挂死 CDP 会话），manual 时挂起待
// handle_dialog 显式应答。弹窗事件记录进 tab 缓冲并追加到工具结果。

function setDialogMode(tabId, args) {
  dialogModes.set(tabId, args?.dialog || 'accept');
  return Date.now();
}

function clearDialogMode(tabId) {
  dialogModes.delete(tabId);
}

function appendDialogNotes(tabId, sinceTs, result) {
  if (!result?.content) return result;
  const notes = (tabBuf(tabId).dialogs || [])
    .filter(d => d.ts >= sinceTs)
    .map(d => `dialog[${d.type}] ${d.answered ? 'auto-answered' : 'PENDING (use handle_dialog)'}: "${d.message}"`);
  if (notes.length) result.content.push({ type: 'text', text: notes.join('\n') });
  return result;
}

// ── Tool handlers ─────────────────────────────────────────────────────────────

const KEY_MAP = {
  enter:'Enter',return:'Enter',esc:'Escape',escape:'Escape',tab:'Tab',
  backspace:'Backspace',delete:'Delete',del:'Delete',insert:'Insert',ins:'Insert',
  home:'Home',end:'End',pageup:'PageUp',pagedown:'PageDown',
  up:'ArrowUp',down:'ArrowDown',left:'ArrowLeft',right:'ArrowRight',
  space:' ',spacebar:' ',ctrl:'Control',control:'Control',alt:'Alt',
  shift:'Shift',cmd:'Meta',command:'Meta',meta:'Meta',win:'Meta',
};
const VK = {Enter:13,Escape:27,Tab:9,Backspace:8,Delete:46,Insert:45,
  Home:36,End:35,PageUp:33,PageDown:34,ArrowUp:38,ArrowDown:40,
  ArrowLeft:37,ArrowRight:39,' ':32,Control:17,Alt:18,Shift:16,Meta:91};

function parseMods(s) {
  if (!s) return 0;
  let m = 0;
  for (const p of s.toLowerCase().split('+').map(x=>x.trim())) {
    if (p==='alt') m|=1;
    else if (p==='ctrl'||p==='control') m|=2;
    else if (p==='meta'||p==='cmd'||p==='command') m|=4;
    else if (p==='shift') m|=8;
  }
  return m;
}

// 图片 token 只取决于像素数，与字节数无关：输出统一缩放到 CSS 像素尺寸并限制长边，
// 避免高 DPR 屏返回 2~3 倍像素被模型服务端二次缩小。质量只影响传输体积。
const SCREENSHOT_QUALITY = { low: 45, medium: 65, high: 85 };
const DEFAULT_MAX_DIMENSION = 1280;
const SOURCE_QUALITY = 92;
const MAX_FULLPAGE_CSS_HEIGHT = 20000;

// tabId -> 最近一次视口截图的缩放比（截图像素 / CSS 像素）。
// 模型按截图像素给出坐标，点击类动作据此换算回页面 CSS 像素。
const shotScale = new Map();

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// basis 为期望输出的基准尺寸（CSS 像素），缺省时以位图自身像素为基准；
// 长边超过 maxDim 时等比缩小，不放大。
async function rescaleImage(base64, srcMime, { basis, maxDim, format, quality }) {
  const src = await (await fetch(`data:${srcMime};base64,${base64}`)).blob();
  const bmp = await createImageBitmap(src);
  const bw = basis?.w ?? bmp.width, bh = basis?.h ?? bmp.height;
  const k = Math.min(1, maxDim / Math.max(bw, bh), bmp.width / bw, bmp.height / bh);
  const width = Math.max(1, Math.round(bw * k));
  const height = Math.max(1, Math.round(bh * k));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (format !== 'png') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, width, height); }
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, width, height);
  bmp.close();
  const out = await canvas.convertToBlob({
    type: `image/${format}`,
    ...(format !== 'png' && { quality: quality / 100 }),
  });
  return { data: await blobToBase64(out), width, height };
}

// opts: { quality: preset|1-100, format: 'jpeg'|'webp'|'png', fullPage, maxDimension,
//         region: 截图坐标系下已换算为 CSS 像素的矩形，输出保留区域原生清晰度 }
// 返回 scale = 输出像素 / CSS 像素（region 时为 null）
async function captureScreenshot(tabId, opts = {}) {
  const format = opts.format || 'jpeg';
  const quality = typeof opts.quality === 'number'
    ? opts.quality : (SCREENSHOT_QUALITY[opts.quality] ?? SCREENSHOT_QUALITY.medium);
  const maxDim = Math.min(opts.maxDimension || DEFAULT_MAX_DIMENSION, 8000);
  const isRegion = !!opts.region;
  const fullPage = !!opts.fullPage && !isRegion;

  let clip, cssW, cssH;
  if (isRegion) {
    const [x0, y0, x1, y1] = opts.region;
    clip = { x: Math.min(x0, x1), y: Math.min(y0, y1),
      width: Math.max(1, Math.abs(x1 - x0)), height: Math.max(1, Math.abs(y1 - y0)), scale: 1 };
  } else {
    if (fullPage) {
      const metrics = await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics').catch(() => null);
      const cs = metrics?.cssContentSize || metrics?.contentSize;
      cssW = Math.ceil(cs?.width || 1280);
      cssH = Math.min(Math.ceil(cs?.height || 720), MAX_FULLPAGE_CSS_HEIGHT);
    } else {
      let vp;
      try {
        [vp] = await chrome.scripting.executeScript({
          target: { tabId },
          func: () => ({ w: window.innerWidth, h: window.innerHeight }),
        });
      } catch { vp = null; }
      cssW = vp?.result?.w || 1280;
      cssH = vp?.result?.h || 720;
    }
    // 在浏览器侧先按目标比例缩小再截取，避免高 DPR 下生成巨大位图
    clip = { x: 0, y: 0, width: cssW, height: cssH, scale: Math.min(1, maxDim / Math.max(cssW, cssH)) };
  }

  const srcFormat = format === 'png' ? 'png' : 'jpeg';
  const res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
    format: srcFormat,
    ...(srcFormat === 'jpeg' && { quality: SOURCE_QUALITY }),
    captureBeyondViewport: fullPage,
    fromSurface: true,
    clip,
  });

  const { data, width, height } = await rescaleImage(res.data, `image/${srcFormat}`, {
    basis: isRegion ? null : { w: cssW, h: cssH },
    maxDim, format, quality,
  });
  return { data, width, height, format, fullPage, scale: isRegion ? null : width / cssW };
}

// 模型基于截图像素给出坐标，换算回页面 CSS 像素；未截图或无缩放时原样返回
function toCss(tabId, pt) {
  const s = shotScale.get(tabId) || 1;
  return s === 1 ? pt : [pt[0] / s, pt[1] / s];
}

// ref 所在 frame 内的坐标加上沿 frame 链的偏移，得到顶层视口坐标；找不到返回 null
async function getElemCoords(tabId, refStr) {
  const parsed = parseRef(refStr);
  if (!parsed) return null;
  const pt = await runInRefFrame(tabId, parsed,
    (ref) => globalThis.__accessibilityTree?.getElementCoordinates(ref, { scrollIntoView: true }) ?? null,
    [parsed.ref]);
  if (!pt) return null;
  if (!parsed.frameId) return pt;
  // 滚动发生在 getElementCoordinates 之后，偏移必须此刻现读
  const off = resolveFrameOffset(parsed.frameId, await collectFrameInfos(tabId));
  if (!off) throw new Error(`Cannot locate frame f${parsed.frameId} in the page (frame handshake incomplete). Run read_page again and retry.`);
  const [x, y] = toTopPoint(off, [pt.x, pt.y]);
  return { x: Math.round(x), y: Math.round(y) };
}

// computer 与 click 工具共用的实现（坐标解析 / CDP 点击序列 / 截图）在 tools/computer-tools.js，
// 依赖注入自这里；顶层 screenshot / click / sleep 工具也在那边注册实现。

async function toolComputer(args) {
  const {action, tabId} = args;
  if (!tabId) return err('tabId is required');
  await ensureCdp(tabId);
  const t0 = setDialogMode(tabId, args);
  let result;
  try {
    result = await computerDispatch(args, tabId, action);
  } finally {
    clearDialogMode(tabId);
  }
  return appendDialogNotes(tabId, t0, result);
}

async function computerDispatch(args, tabId, action) {
  switch(action) {
    case 'screenshot': {
      return takeScreenshot(tabId, args);
    }
    case 'wait': {
      await sleep(Math.min((args.duration||1),10)*1000);
      return ok([{type:'text',text:`Waited ${args.duration||1}s`}]);
    }
    case 'scroll': {
      const dir = args.scroll_direction||'down', n = Math.min(args.scroll_amount||3,10)*100;
      const dx = dir==='left'?-n:dir==='right'?n:0;
      const dy = dir==='up'?-n:dir==='down'?n:0;
      const [cx,cy] = args.coordinate ? toCss(tabId, args.coordinate) : [640,360];
      try {
        await chrome.debugger.sendCommand({tabId},'Input.dispatchMouseEvent',
          {type:'mouseWheel',x:cx,y:cy,deltaX:dx,deltaY:dy});
      } catch {
        await chrome.scripting.executeScript({target:{tabId},
          func:(x,y,ddx,ddy)=>{
            let el=document.elementFromPoint(x,y);
            for(;el;el=el.parentElement){const s=getComputedStyle(el);if(/(auto|scroll)/.test(s.overflow+s.overflowY))break;}
            (el||window).scrollBy({left:ddx,top:ddy,behavior:'instant'});
          },args:[cx,cy,dx,dy]});
      }
      return ok([{type:'text',text:`Scrolled ${dir} ${n/100} ticks`}]);
    }
    case 'scroll_to': {
      if (!args.ref) return err('ref required for scroll_to');
      const parsed = parseRef(args.ref);
      if (!parsed) return err(refNotFound(args.ref));
      await ensureCs(tabId);
      const found = await runInRefFrame(tabId, parsed,
        (ref) => { const el = globalThis.__accessibilityTree?.getElementByRef(ref);
          if (!el) return false; el.scrollIntoView({ behavior: 'instant', block: 'center' }); return true; },
        [parsed.ref]);
      return found ? ok([{type:'text',text:`Scrolled to ${args.ref}`}]) : err(refNotFound(args.ref));
    }
    case 'type': {
      const text = args.text || '';
      if (!text.length) return ok([{ type: 'text', text: 'Typed 0 chars' }]);

      // 按换行符拆分：普通文本段用 insertText 批量发送，换行用 keyDown/keyUp
      const segments = text.split(/(\n|\r)/);
      for (const seg of segments) {
        if (seg === '\n' || seg === '\r') {
          await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent',
            { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
          await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent',
            { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        } else if (seg.length > 0) {
          await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text: seg });
        }
      }
      return ok([{ type: 'text', text: `Typed ${text.length} chars` }]);
    }
    case 'key': {
      const repeat = Math.min(args.repeat||1,100);
      const parts = (args.text||'').split('+').map(s=>s.trim());
      const rawKey = parts[parts.length-1];
      const key = KEY_MAP[rawKey.toLowerCase()]||rawKey;
      const mods = parseMods(parts.slice(0,-1).join('+'));
      // 单个非 ASCII 字符（中文、emoji 等）没有虚拟键码，dispatchKeyEvent 只带 key
      // 不带 text 时不会产生字符输入——旧实现却返回 "Key: 中" 的成功文案，静默无效。
      // 无修饰键时改走 Input.insertText（与 type action 同一 CJK 安全通道）；
      // 带修饰键（如 ctrl+中）语义不明，直接报错让调用方改用正确写法。
      const isSingleNonAscii = [...key].length === 1 && key.codePointAt(0) > 0x7f;
      if (isSingleNonAscii) {
        if (mods) return err(`key "${args.text}": a modifier cannot combine with the non-ASCII character "${key}". Use action:"type" with text:"${key}" instead.`);
        for (let i=0;i<repeat;i++) {
          await chrome.debugger.sendCommand({tabId},'Input.insertText',{ text: key });
        }
        return ok([{type:'text',text:`Inserted "${key}"${repeat>1?` x${repeat}`:''} (non-ASCII key routed through insertText)`}]);
      }
      const vk = VK[key]||null;
      const kd = {type:'keyDown',key,modifiers:mods,...vk&&{windowsVirtualKeyCode:vk,nativeVirtualKeyCode:vk}};
      const ku = {...kd,type:'keyUp'};
      for (let i=0;i<repeat;i++) {
        await chrome.debugger.sendCommand({tabId},'Input.dispatchKeyEvent',kd);
        await chrome.debugger.sendCommand({tabId},'Input.dispatchKeyEvent',ku);
      }
      return ok([{type:'text',text:`Key: ${args.text}${repeat>1?` x${repeat}`:''}`}]);
    }
    case 'hover': {
      let x,y;
      if (args.ref) {
        await ensureCs(tabId);
        const c = await getElemCoords(tabId,args.ref);
        if (!c) return err(refNotFound(args.ref));
        x=c.x; y=c.y;
      } else if (args.coordinate) {[x,y]=toCss(tabId,args.coordinate);} else return err('coordinate or ref required');
      await chrome.debugger.sendCommand({tabId},'Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
      const [lx,ly] = args.coordinate || [x,y];
      return ok([{type:'text',text:`Hovered at (${Math.round(lx)},${Math.round(ly)})`}]);
    }
    case 'zoom': {
      const region = args.region || [0,0,100,100];
      const [cx0,cy0] = toCss(tabId, [region[0],region[1]]);
      const [cx1,cy1] = toCss(tabId, [region[2],region[3]]);
      const { data, width, height, format } = await captureScreenshot(tabId, {
        region: [cx0,cy0,cx1,cy1],
        quality: args.quality ?? 'medium',
        format: args.format,
        maxDimension: args.maxDimension,
      });
      const [x0,y0,x1,y1] = region;
      return ok([{type:'text',text:`Zoomed (${x0},${y0})-(${x1},${y1}) → ${width}x${height}`},{type:'image',data,mimeType:`image/${format}`}]);
    }
    case 'left_click_drag': {
      const [osx,osy]=args.start_coordinate||[0,0], [oex,oey]=args.coordinate||[0,0];
      const [sx,sy]=toCss(tabId,[osx,osy]), [ex,ey]=toCss(tabId,[oex,oey]);
      const mods=parseMods(args.modifiers);
      await chrome.debugger.sendCommand({tabId},'Input.dispatchMouseEvent',{type:'mouseMoved',x:sx,y:sy,modifiers:mods});
      await sleep(50);
      await chrome.debugger.sendCommand({tabId},'Input.dispatchMouseEvent',{type:'mousePressed',x:sx,y:sy,button:'left',clickCount:1,modifiers:mods});
      await sleep(50);
      await chrome.debugger.sendCommand({tabId},'Input.dispatchMouseEvent',{type:'mouseMoved',x:ex,y:ey,modifiers:mods});
      await sleep(100);
      await chrome.debugger.sendCommand({tabId},'Input.dispatchMouseEvent',{type:'mouseReleased',x:ex,y:ey,button:'left',clickCount:1,modifiers:mods});
      return ok([{type:'text',text:`Dragged (${osx},${osy})→(${oex},${oey})`}]);
    }
    default: { // left_click, right_click, double_click, triple_click
      const pt = await resolveClickPoint(args, tabId);
      if (pt.error) return pt.error;
      const btn = action==='right_click'?'right':'left';
      const cnt = action==='double_click'?2:action==='triple_click'?3:1;
      const mods = parseMods(args.modifiers);
      await dispatchClick(tabId, { x: pt.x, y: pt.y, button: btn, clickCount: cnt, modifiers: mods });
      const [lx,ly] = args.coordinate || [pt.x, pt.y];
      return ok([{type:'text',text:`${action} at (${Math.round(lx)},${Math.round(ly)})`}]);
    }
  }
}
async function toolReadPage(args) {
  const tabId = args.tabId; if (!tabId) return err('tabId required');
  await ensureCs(tabId);
  const filter = args.filter||'all', depth = args.depth||15, maxChars = args.max_chars||50000;
  const refId = args.ref_id||null;
  const parsedRef = refId ? parseRef(refId) : null;
  if (refId && !parsedRef) return err(refNotFound(refId));

  const func = (f, d, m, ri) => {
    const t = globalThis.__accessibilityTree;
    if (!t) return { error: 'Accessibility tree not available' };
    const info = globalThis.__frameLink?.info();
    return { ...t.generate(f, d, m, ri), url: location.href, name: window.name || '', depth: info?.depth ?? 0 };
  };
  const target = parsedRef ? { tabId, frameIds: [parsedRef.frameId] } : { tabId, allFrames: true };
  let injected;
  try {
    injected = await chrome.scripting.executeScript({ target, func, args: [filter, depth, maxChars, parsedRef ? parsedRef.ref : null] });
  } catch (e) {
    return err(parsedRef ? refNotFound(refId) : `Failed to generate page tree: ${e.message}`);
  }
  const results = injected.filter(r => r.result && !r.result.error).map(r => ({ frameId: r.frameId, ...r.result }));
  const main = results.find(r => r.frameId === 0) || results[0];
  if (!main) return err(injected[0]?.result?.error || 'Failed to generate page tree');
  if (parsedRef && String(main.tree).startsWith('[Error]')) return err(refNotFound(refId));

  const merged = mergeFrameTrees(results, maxChars);
  const trunc = merged.truncated ? ', truncated — use ref_id or increase max_chars' : '';
  const frames = merged.frameCount > 1 ? `, ${merged.frameCount} frames` : '';
  return ok([{type:'text',text:`Page tree (${merged.elementCount} elements${frames}, filter:${filter}${trunc}):\n\n${merged.body || '(empty)'}`}]);
}

async function toolFind(args) {
  const tabId = args.tabId; if (!tabId) return err('tabId required');
  await ensureCs(tabId);
  const merged = mergeFindResults(await searchAllFrames(tabId, args.query||'', args.max_results||20), args.max_results||20);
  if (!merged.length) return ok([{type:'text',text:`No elements found matching: "${args.query}"`}]);
  return ok([{type:'text',text:`Found ${merged.length} elements:\n\n${formatFindLines(merged).join('\n')}`}]);
}

// form_input / form_input_multi 的核心：在 ref 所属 frame 里找到元素并设置值。
// 单个设置与批量共享 content-scripts/form-value.js 的页面侧实现，
// 返回 { success, fieldName } 或 { success:false, error }。
async function setFieldValue(tabId, ref, value) {
  const parsed = parseRef(ref);
  if (!parsed) return { error: refNotFound(ref) };
  await ensureCs(tabId);
  const res = await runInRefFrame(tabId, parsed,
    (r, v) => globalThis.__formValue
      ? globalThis.__formValue.set(r, v)
      : { success: false, error: 'Form value script not available' },
    [parsed.ref, value]);
  if (!res) return { error: refNotFound(ref) };
  if (!res.success) {
    if (res.error !== 'not-found') return { error: res.error || 'Failed to set value' };
    // ref 解析失败时问一句原因，给模型可执行的动作而非笼统的 not found（S1）
    const reason = await explainRefFailure(tabId, ref);
    return { error: refFailureMessage(ref, reason) };
  }
  return { fieldName: res.fieldName };
}

async function toolFormInput(args) {
  const {tabId,ref,value} = args;
  if (!tabId) return err('tabId required');
  if (!ref) return err('ref required');
  const res = await setFieldValue(tabId, ref, value);
  if (res.error) return err(res.error);
  return ok([{type:'text',text:`Set value for ${res.fieldName}`}]);
}

// form_input 的批量版：按顺序逐个设置，第一个失败即停并指明第几个字段、ref 与原因
async function toolFormInputMulti(args) {
  const {tabId, fields} = args;
  if (!tabId) return err('tabId required');
  if (!Array.isArray(fields) || !fields.length) return err('fields required');
  let done = 0;
  for (const field of fields) {
    if (!field?.ref) return err(`field ${done + 1} of ${fields.length}: ref required`);
    const res = await setFieldValue(tabId, field.ref, field.value);
    if (res.error) {
      const which = done ? ` (after ${done} field${done > 1 ? 's' : ''} set)` : '';
      return err(`field ${done + 1} of ${fields.length}, ref "${field.ref}": ${res.error}${which}`);
    }
    done++;
  }
  return ok([{type:'text',text:`Set ${done} fields`}]);
}
async function toolNavigate(args) {
  const {tabId, url} = args;
  if (!tabId) return err('tabId required');
  if (!url) return err('url required');
  const t0 = setDialogMode(tabId, args);
  let result;
  try {
    result = await navigateImpl(args);
  } finally {
    clearDialogMode(tabId);
  }
  return appendDialogNotes(tabId, t0, result);
}

async function navigateImpl({tabId, url, force=false}) {

  if (url === 'back' || url === 'forward') {
    const before = (await getTab(tabId)).url;
    try {
      url === 'back' ? await chrome.tabs.goBack(tabId) : await chrome.tabs.goForward(tabId);
    } catch {
      await chrome.scripting.executeScript({target:{tabId},
        func:d=>d==='back'?history.back():history.forward(), args:[url]});
    }
    await waitForLoad(tabId, 5000);
    const after = (await getTab(tabId));
    if (after.url === before) return ok([{type:'text',text:`Cannot go ${url}: no page in history`}]);
    return ok([{type:'text',text:`Navigated ${url} to: ${after.url}\nTitle: ${after.title}`}]);
  }

  const norm = normalizeUrl(url);
  if (norm.error) return err(norm.error);
  const finalUrl = norm.url;

  const t0 = Date.now();
  await chrome.tabs.update(tabId, {url: finalUrl});
  await waitForLoad(tabId, 10000);
  const tab = await getTab(tabId);
  const ms = ((Date.now()-t0)/1000).toFixed(1);
  const redir = tab.url !== finalUrl ? ` (redirected from ${finalUrl})` : '';
  return ok([{type:'text',text:`Navigated to: ${tab.url}${redir}\nTitle: ${tab.title}\nDuration: ${ms}s`}]);
}

function waitForLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(ok);
    };
    function listener(updatedTabId, info) {
      if (updatedTabId !== tabId || info.status !== 'complete') return;
      finish(true);
    }
    const timer = setTimeout(() => finish(false), timeoutMs);
    // 先注册监听、再查状态，关闭 TOCTOU 窗口：
    // - 导航在注册前就完成 → 下面的 get 查到 status==='complete'
    // - 在注册后完成 → listener 捕获
    // 旧实现先 get 再 addListener，两步之间完成的导航两头落空（事件已发但没监听、
    // get 又已返回 loading），只能等超时误报 "still loading"。
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then(tab => {
      if (tab.status === 'complete') finish(true);
    }).catch(() => finish(false));
  });
}

async function toolResizeWindow(args) {
  const {tabId, width=1280, height=720} = args;
  const w = Math.max(400,Math.min(7680,width)), h = Math.max(300,Math.min(4320,height));
  let winId;
  if (tabId) { try { winId=(await chrome.tabs.get(tabId)).windowId; } catch {} }
  if (!winId) { const [win]=await chrome.windows.getAll({populate:false}); winId=win?.id; }
  if (!winId) return err('No window found');
  await chrome.windows.update(winId,{width:w,height:h});
  if (tabId) shotScale.delete(tabId);
  return ok([{type:'text',text:`Window resized to ${w}x${h}`}]);
}

async function toolReadConsole(args) {
  const {tabId, pattern, onlyErrors=false, clear=false, limit=100} = args;
  if (!tabId) return err('tabId required');
  await ensureCdp(tabId);
  const buf = tabBuf(tabId);
  let msgs = [...buf.console];
  if (onlyErrors) msgs = msgs.filter(m=>m.type==='error'||m.type==='exception');
  if (pattern) {
    let re; try { re=new RegExp(pattern,'i'); } catch(e){return err(`Invalid pattern: ${e.message}`);}
    msgs = msgs.filter(m=>re.test(m.args));
  }
  msgs = msgs.slice(-limit);
  if (clear) buf.console=[];
  if (!msgs.length) return ok([{type:'text',text:'No console messages'}]);
  const lines = msgs.map(m=>{
    const t=new Date(m.timestamp).toISOString().slice(11,19);
    return `[${t}] [${m.type.toUpperCase().padEnd(5)}] ${m.args}`;
  });
  return ok([{type:'text',text:`Console (${msgs.length}${clear?', cleared':''}):\n\n${lines.join('\n')}`}]);
}

async function probeTab(tabId) {
  await ensureCs(tabId);
  await ensureCdp(tabId);
  return { contentScriptReady: true, cdpAttached: true, lastAttachError: null };
}

const {
  toolTabsList, toolTabCreate, toolTabClose, toolTabActivate,
  toolTabReload, toolTabDuplicate, toolTabGroup, toolTabWorkspace,
} = createTabsTool({ chrome, ok, err, waitForLoad, sleep, probeTab });
const { toolNetworkList, toolNetworkDetail, toolNetworkContract, toolNetworkWait, toolRequestReplay, rawBodies: networkRawBodies } = createNetworkTool({ chrome, ok, err, ensureCdp, tabBuf, sleep });
const toolStorage = createStorageTool({ chrome, ok, err });
const interceptStore = createInterceptStore();
const intercept = createInterceptTools({
  chrome, ok, err, ensureCdp, store: interceptStore, sleep,
  markAttached: (tabId) => cdpReady.add(tabId),
});

async function toolWaitFor(args) {
  const { tabId, condition, text, urlPattern, milliseconds, idleMs=750, timeoutMs=15000 } = args;
  if (!tabId) return err('tabId required');
  if (!condition) return err('condition required');
  const t0 = Date.now();
  const deadline = t0 + timeoutMs;
  let lastObserved = '';

  while (Date.now() < deadline) {
    try {
      if (condition === 'time') {
        await sleep(Math.min(milliseconds || 1000, Math.max(deadline - Date.now(), 0)));
        return ok([{type:'text',text:`Waited ${milliseconds || 1000}ms`}]);
      }
      if (condition === 'url') {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const url = tab?.url || '';
        lastObserved = url;
        if (urlPattern && url.includes(urlPattern))
          return ok([{type:'text',text:`URL matched after ${Date.now()-t0}ms: ${url}`}]);
      } else if (condition === 'network_idle') {
        await ensureCdp(tabId);
        const store = tabBuf(tabId).network;
        const quiet = Date.now() - (store.lastStartedAt() || t0);
        lastObserved = `${store.size()} requests buffered, last ${quiet}ms ago`;
        if (quiet >= idleMs)
          return ok([{type:'text',text:`Network idle after ${Date.now()-t0}ms (no new requests for ${quiet}ms)`}]);
      } else {
        await ensureCs(tabId);
        const found = (await searchAllFrames(tabId, text||'', 1)).some(f => f.items.length > 0);
        lastObserved = found ? `element "${text}" present` : `element "${text}" absent`;
        if (condition === 'element' && found)
          return ok([{type:'text',text:`Element "${text}" appeared after ${Date.now()-t0}ms`}]);
        if (condition === 'element_gone' && !found)
          return ok([{type:'text',text:`Element "${text}" gone after ${Date.now()-t0}ms`}]);
      }
    } catch (e) {
      // 页面导航中/CDP 重连中等瞬态错误：记入观察状态继续轮询
      lastObserved = `probe failed: ${e.message}`;
    }
    await sleep(300);
  }
  return err(`Timeout after ${timeoutMs}ms waiting for ${condition}. Last state: ${lastObserved}`);
}

async function toolHandleDialog(args) {
  const { tabId, accept=true, promptText } = args;
  if (!tabId) return err('tabId required');
  await ensureCdp(tabId);
  const pending = (tabBuf(tabId).dialogs || []).filter(d => !d.answered).pop();
  if (!pending) return err('No pending dialog on this tab');
  await chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog',
    { accept, ...(promptText != null && { promptText }) });
  pending.answered = true;
  return ok([{type:'text',text:`Dialog [${pending.type}] ${accept ? 'accepted' : 'dismissed'}: "${pending.message}"`}]);
}

async function toolSavePdf(args) {
  const { tabId, saveTo, paperFormat='A4', landscape=false, printBackground=true, scale=1 } = args;
  if (!tabId) return err('tabId required');
  if (!saveTo) return err('saveTo required');
  await ensureCdp(tabId);
  const res = await chrome.debugger.sendCommand({ tabId }, 'Page.printToPDF', {
    format: paperFormat, landscape, printBackground, scale,
    transferMode: 'ReturnAsBase64',
  });
  return ok([
    {type:'text',text:`PDF generated (${paperFormat}${landscape ? ', landscape' : ''})`},
    {type:'image',data:res.data,mimeType:'application/pdf'},
  ]);
}

async function toolCookies(args) {
  const { action, url, domain, name, cookies } = args;
  try {
    if (action === 'get') {
      if (!url && !domain) return err('url or domain required');
      const query = { ...(url && { url }), ...(domain && { domain }), ...(name && { name }) };
      const list = await chrome.cookies.getAll(query);
      const out = list.slice(0, 200).map(c => ({
        name: c.name, value: c.value, domain: c.domain, path: c.path,
        secure: c.secure, httpOnly: c.httpOnly,
        expires: c.expirationDate ? new Date(c.expirationDate * 1000).toISOString() : 'session',
      }));
      return ok([{type:'text',text:`Cookies (${out.length}${list.length > 200 ? ', truncated' : ''}):\n\n${JSON.stringify(out, null, 2)}`}]);
    }
    if (action === 'set') {
      if (!url || !cookies?.length) return err('url and cookies required');
      const results = [];
      for (const c of cookies) {
        try {
          await chrome.cookies.set({ url, ...(domain && { domain }), ...c });
          results.push(`ok ${c.name}`);
        } catch (e) { results.push(`FAIL ${c.name}: ${e.message}`); }
      }
      return ok([{type:'text',text:`Set cookies for ${url}:\n${results.join('\n')}`}]);
    }
    if (action === 'remove') {
      if (!url || !name) return err('url and name required');
      await chrome.cookies.remove({ url, name });
      return ok([{type:'text',text:`Removed cookie ${name} on ${url}`}]);
    }
    // clear：强制带 domain 范围，避免误清全浏览器
    if (!domain) return err('clear requires a domain (safety: no whole-browser wipe)');
    const list = await chrome.cookies.getAll({ domain });
    let removed = 0;
    for (const c of list) {
      const scheme = c.secure ? 'https' : 'http';
      await chrome.cookies.remove({ url: `${scheme}://${c.domain.replace(/^\./, '')}${c.path}`, name: c.name }).catch(() => {});
      removed++;
    }
    return ok([{type:'text',text:`Cleared ${removed} cookies for domain ${domain}`}]);
  } catch (e) { return err(e.message); }
}

async function toolDownloads(args) {
  const { action, urlFilter, downloadId, timeoutMs = 120000 } = args;
  try {
    if (action === 'list') {
      const items = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 500 });
      const filtered = urlFilter ? items.filter(d => d.url.includes(urlFilter)) : items;
      const lines = filtered.slice(0, 20).map(d =>
        `[${d.id}] ${d.state} ${(d.bytesReceived/1024).toFixed(0)}KB/${((d.totalBytes||0)/1024).toFixed(0)}KB\n    ${d.filename}\n    ${d.url}`);
      return ok([{type:'text',text:`Downloads (${filtered.length}):\n\n${lines.join('\n') || '(none)'}`}]);
    }
    if (action === 'wait') {
      let target = downloadId ?? null;
      if (!target) {
        if (!urlFilter) return err('urlFilter or downloadId required');
        const items = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 500 });
        const hit = items.find(d => d.url.includes(urlFilter) && d.state === 'in_progress')
          || items.find(d => d.url.includes(urlFilter));
        if (!hit) return err(`No download matching "${urlFilter}"`);
        target = hit.id;
        if (hit.state === 'complete')
          return ok([{type:'text',text:`Download ${target} already complete: ${hit.filename}`}]);
      }
      const outcome = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          chrome.downloads.onChanged.removeListener(h);
          resolve({ timeout: true });
        }, timeoutMs);
        function h(delta) {
          if (delta.id !== target || !delta.state) return;
          if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
            clearTimeout(timer);
            chrome.downloads.onChanged.removeListener(h);
            resolve({ state: delta.state.current });
          }
        }
        chrome.downloads.onChanged.addListener(h);
      });
      const [item] = await chrome.downloads.search({ id: target });
      if (!item) return err(`Download ${target} not found`);
      if (outcome.timeout)
        return err(`Timeout after ${timeoutMs}ms: state=${item.state}, ${item.bytesReceived}/${item.totalBytes} bytes — ${item.filename}`);
      if (item.state === 'complete')
        return ok([{type:'text',text:`Download complete: ${item.filename}\nURL: ${item.url}`}]);
      return err(`Download ${item.state}: ${item.filename}${item.error ? ` (${item.error})` : ''}`);
    }
    // erase：仅清历史记录，不删文件
    if (!downloadId && !urlFilter) return err('downloadId or urlFilter required');
    const ids = downloadId ? [downloadId]
      : (await chrome.downloads.search({ limit: 500 })).filter(d => d.url.includes(urlFilter)).map(d => d.id);
    for (const id of ids) await chrome.downloads.erase({ id }).catch(() => {});
    return ok([{type:'text',text:`Erased ${ids.length} download history entries (files kept)`}]);
  } catch (e) { return err(e.message); }
}

// ── state：一次性只读快照 ─────────────────────────────────────────────────────
// 模型只需要"现在在哪个页面、有没有弹窗/错误"这类定位信息时，用一次调用替代
// tabs_list + read_console_messages + network_list 的组合探查，省往返与 token。
async function toolState() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (!tab) return err('No active tab in the current window');
  const tabId = tab.id;
  const buf = tabBuf(tabId);
  // 真实 frame 数走 webNavigation（本地 API，不需 CDP）；受限页面拿不到时为 null。
  // frameContexts 是 CDP 的 Runtime 执行上下文跟踪，未 attach debugger 时恒为 0，
  // 语义与"页面 frame 数"完全不同，故单独命名为 trackedContexts 而非混作 frames。
  const frames = await chrome.webNavigation.getAllFrames({ tabId })
    .then((list) => (Array.isArray(list) ? list.length : null)).catch(() => null);
  return ok([{ type: 'text', text: JSON.stringify({
    activeTabId: tabId,
    url: tab.url || '',
    title: tab.title || '',
    frames,
    trackedContexts: frameContexts.get(tabId)?.length ?? 0,
    cdpAttached: cdpReady.has(tabId),
    pendingDialogs: (buf.dialogs || []).filter(d => !d.answered).length,
    networkBuffered: buf.network.size(),
    consoleErrors: buf.console.filter(m => m.type === 'error').length,
    interceptActive: interceptStore.isActive(tabId),
  }) }]);
}

// ── performance / emulate 族 ──────────────────────────────────────────────────
// tabId -> { events, truncated, resolve }  (Tracing.* 事件由 chrome.debugger.onEvent 填充)
const traceSessions = new Map();
// 设置过 emulate 覆盖的标签页 -> 已生效的项名集合：导航时不能 detach，否则覆盖随调试会话一起丢失；reset 时按项还原
const emulatedTabs = new Map();
const MAX_TRACE_EVENTS = 600000;
const TRACE_CATEGORIES = [
  'devtools.timeline', 'disabled-by-default-devtools.timeline', 'loading',
  'v8.execute', 'blink.user_timing',
];

const NETWORK_PRESETS = {
  'Offline': { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
  'Slow 3G': { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 50000 },
  'Fast 3G': { offline: false, latency: 562, downloadThroughput: 180000, uploadThroughput: 84375 },
  'Fast 4G': { offline: false, latency: 165, downloadThroughput: 1012500, uploadThroughput: 168750 },
  'none': { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
};

const PAGE_VITALS_EXPR = `(async () => {
  const out = {};
  const nav = performance.getEntriesByType('navigation')[0];
  if (nav) out.nav = { ttfb: Math.round(nav.responseStart), dcl: Math.round(nav.domContentLoadedEventEnd),
    load: Math.round(nav.loadEventEnd), transferKB: Math.round(nav.transferSize / 1024) };
  const fcp = performance.getEntriesByName('first-contentful-paint')[0];
  if (fcp) out.fcp = Math.round(fcp.startTime);
  let lcp = null, cur = 0, curStart = 0, curLast = 0, cls = 0, inp = 0;
  const observers = [];
  const watch = (type, cb, extra) => {
    try {
      const o = new PerformanceObserver(l => l.getEntries().forEach(cb));
      o.observe({ type, buffered: true, ...extra });
      observers.push(o);
    } catch {}
  };
  watch('largest-contentful-paint', e => { lcp = e; });
  watch('layout-shift', e => {
    if (e.hadRecentInput) return;
    if (cur && e.startTime - curLast < 1000 && e.startTime - curStart < 5000) cur += e.value;
    else { cur = e.value; curStart = e.startTime; }
    curLast = e.startTime;
    cls = Math.max(cls, cur);
  });
  watch('event', e => { if (e.interactionId) inp = Math.max(inp, e.duration); }, { durationThreshold: 16 });
  await new Promise(r => setTimeout(r, 100));
  observers.forEach(o => o.disconnect());
  if (lcp) out.lcp = { time: Math.round(lcp.startTime), size: lcp.size,
    el: lcp.element ? lcp.element.tagName.toLowerCase() : null, url: lcp.url || null };
  out.cls = Math.round(cls * 1000) / 1000;
  out.inp = inp ? Math.round(inp) : null;
  const res = performance.getEntriesByType('resource');
  out.resources = { count: res.length, transferKB: Math.round(res.reduce((s, r) => s + (r.transferSize || 0), 0) / 1024),
    slowest: res.slice().sort((a, b) => b.duration - a.duration).slice(0, 5)
      .map(r => ({ url: clipUrl(r.name, 120), ms: Math.round(r.duration) })) };
  out.domNodes = document.getElementsByTagName('*').length;
  return JSON.stringify(out);
})()`;

async function perfMetrics(tabId) {
  await ensureCdp(tabId);
  const ev = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate',
    { expression: PAGE_VITALS_EXPR, awaitPromise: true, returnByValue: true });
  if (ev.exceptionDetails) return err(ev.exceptionDetails.exception?.description || 'vitals script failed');
  const v = JSON.parse(ev.result.value);

  await chrome.debugger.sendCommand({ tabId }, 'Performance.enable');
  let cdp = {};
  try {
    const { metrics } = await chrome.debugger.sendCommand({ tabId }, 'Performance.getMetrics');
    for (const m of metrics) cdp[m.name] = m.value;
  } finally {
    await chrome.debugger.sendCommand({ tabId }, 'Performance.disable').catch(() => {});
  }
  const mb = (n) => n == null ? 'n/a' : `${(n / 1048576).toFixed(1)} MB`;
  const ms = (s) => s == null ? 'n/a' : `${Math.round(s * 1000)} ms`;

  const lines = [
    'Core Web Vitals (current page lifetime; INP is the worst observed interaction, approximate)',
    `  LCP: ${v.lcp ? `${v.lcp.time} ms (${v.lcp.el || 'unknown'}, size ${v.lcp.size}${v.lcp.url ? `, ${clipUrl(v.lcp.url, 80)}` : ''})` : 'not observed'}`,
    `  CLS: ${v.cls}`,
    `  INP: ${v.inp != null ? `${v.inp} ms` : 'no interactions yet'}`,
    `  FCP: ${v.fcp != null ? `${v.fcp} ms` : 'n/a'}`,
  ];
  if (v.nav) lines.push('Navigation', `  TTFB ${v.nav.ttfb} ms · DOMContentLoaded ${v.nav.dcl} ms · load ${v.nav.load} ms · document ${v.nav.transferKB} KB`);
  lines.push(
    'Runtime (CDP Performance.getMetrics)',
    `  JS heap ${mb(cdp.JSHeapUsedSize)} used / ${mb(cdp.JSHeapTotalSize)} total · DOM nodes ${v.domNodes} · listeners ${cdp.JSEventListeners ?? 'n/a'} · documents ${cdp.Documents ?? 'n/a'} · frames ${cdp.Frames ?? 'n/a'}`,
    `Resources: ${v.resources.count} requests, ${v.resources.transferKB} KB transferred (cross-origin/cached entries report 0, so this is a lower bound)`,
    'Slowest resources:',
    ...v.resources.slowest.map(r => `  ${r.ms} ms  ${r.url}`),
  );
  return ok([{ type: 'text', text: lines.join('\n') }]);
}

const SCRIPT_EVENTS = new Set(['EvaluateScript', 'v8.compile', 'v8.compileModule', 'FunctionCall',
  'v8.callFunction', 'v8.run', 'TimerFire', 'EventDispatch', 'FireAnimationFrame', 'RunMicrotasks', 'XHRReadyStateChange']);
const LAYOUT_EVENTS = new Set(['UpdateLayoutTree', 'Layout']);
const PAINT_EVENTS = new Set(['Paint', 'PrePaint', 'Layerize', 'Commit', 'UpdateLayer', 'CompositeLayers', 'HitTest']);

function analyzeTrace(events, truncated) {
  const started = events.find(e => e.name === 'TracingStartedInBrowser');
  const frames = started?.args?.data?.frames || [];
  const mainFrame = frames.find(f => f.isInPrimaryMainFrame) || frames.find(f => !f.parent) || frames[0];
  const mainThreads = events.filter(e => e.ph === 'M' && e.name === 'thread_name' && e.args?.name === 'CrRendererMain');
  const main = mainThreads.find(e => e.pid === mainFrame?.processId) || mainThreads[0];
  if (!main) return null;

  const mine = events.filter(e => e.pid === main.pid);
  const navStart = mine.filter(e => e.name === 'navigationStart' && e.args?.data?.isLoadingMainFrame).pop();
  const t0 = (navStart ?? started)?.ts ?? mine.reduce((m, e) => e.ts && e.ts < m ? e.ts : m, Infinity);
  const rel = (ts) => Math.round((ts - t0) / 1000);

  const fcp = mine.find(e => e.name === 'firstContentfulPaint' && e.ts >= t0);
  const lcp = mine.filter(e => e.name === 'largestContentfulPaint::Candidate' && e.ts >= t0).pop();
  const cls = mine.filter(e => e.name === 'LayoutShift' && e.args?.data?.is_main_frame && !e.args?.data?.had_recent_input)
    .reduce((s, e) => s + (e.args.data.score || 0), 0);

  const sorted = mine.filter(e => e.tid === main.tid && e.ph === 'X' && e.dur != null)
    .sort((a, b) => a.ts - b.ts || b.dur - a.dur);
  const stack = [], nodes = [];
  for (const e of sorted) {
    while (stack.length && stack[stack.length - 1].end <= e.ts) stack.pop();
    const node = { e, end: e.ts + e.dur, child: 0 };
    if (stack.length) stack[stack.length - 1].child += e.dur;
    stack.push(node); nodes.push(node);
  }
  const buckets = { scripting: 0, layout: 0, paint: 0, parsing: 0, other: 0 };
  for (const { e, child } of nodes) {
    const self = e.dur - child;
    if (SCRIPT_EVENTS.has(e.name)) buckets.scripting += self;
    else if (LAYOUT_EVENTS.has(e.name)) buckets.layout += self;
    else if (PAINT_EVENTS.has(e.name)) buckets.paint += self;
    else if (e.name === 'ParseHTML') buckets.parsing += self;
    else buckets.other += self;
  }
  const tasks = nodes.filter(n => n.e.name === 'RunTask' && n.e.dur >= 50000);
  const afterFcp = fcp ? tasks.filter(n => n.e.ts >= fcp.ts) : tasks;
  const blocking = afterFcp.reduce((s, n) => s + (n.e.dur - 50000), 0);
  const topScripts = nodes.filter(n => n.e.name === 'EvaluateScript' || n.e.name === 'FunctionCall')
    .sort((a, b) => b.e.dur - a.e.dur).slice(0, 5);

  const f = (us) => `${Math.round(us / 1000)} ms`;
  const lines = [
    `Trace summary (main frame renderer pid ${main.pid}${truncated ? ', TRUNCATED at event cap' : ''})`,
    navStart ? 'Window: from main-frame navigation start' : 'Window: from trace start (no navigation recorded; use reload:true for load metrics)',
    `  FCP: ${fcp ? `${rel(fcp.ts)} ms` : 'not observed'}`,
    `  LCP: ${lcp ? `${rel(lcp.ts)} ms (${lcp.args?.data?.type || 'unknown'}, size ${lcp.args?.data?.size ?? 'n/a'})` : 'not observed'}`,
    `  CLS: ${Math.round(cls * 1000) / 1000}`,
    `  Blocking time (long-task excess over 50 ms${fcp ? ', after FCP' : ''}): ${f(blocking)}`,
    `Main thread self time: scripting ${f(buckets.scripting)} · layout/style ${f(buckets.layout)} · paint ${f(buckets.paint)} · parsing ${f(buckets.parsing)} · other ${f(buckets.other)}`,
    `Long tasks (>=50 ms): ${tasks.length}`,
    ...tasks.sort((a, b) => b.e.dur - a.e.dur).slice(0, 8).map(n => `  ${f(n.e.dur)} at +${rel(n.e.ts)} ms`),
    'Heaviest script calls:',
    ...topScripts.map(({ e }) => {
      const d = e.args?.data || {};
      const where = d.url ? `${clipUrl(d.url, 90)}${d.lineNumber != null ? `:${d.lineNumber}` : ''}` : (d.functionName || '(anonymous)');
      return `  ${f(e.dur)}  ${e.name}  ${where}`;
    }),
  ];
  return lines.join('\n');
}

async function toolPerformance(args) {
  const { tabId, action, reload = false } = args;
  if (!tabId) return err('tabId required');
  try {
    if (action === 'metrics') return await perfMetrics(tabId);

    if (action === 'trace_start') {
      if (traceSessions.has(tabId)) return err('A trace is already running on this tab; call trace_stop first');
      await ensureCdp(tabId);
      const session = { events: [], truncated: false, resolve: null };
      traceSessions.set(tabId, session);
      try {
        await chrome.debugger.sendCommand({ tabId }, 'Tracing.start', {
          traceConfig: { recordMode: 'recordAsMuchAsPossible', includedCategories: TRACE_CATEGORIES },
        });
        if (reload) await chrome.debugger.sendCommand({ tabId }, 'Page.reload', { ignoreCache: true });
      } catch (e) { traceSessions.delete(tabId); throw e; }
      return ok([{ type: 'text', text: `Trace started${reload ? ' (page reloading)' : ''}. Interact with the page, then call performance with action "trace_stop".` }]);
    }

    if (action === 'trace_stop') {
      const session = traceSessions.get(tabId);
      if (!session) return err('No trace running on this tab; call trace_start first');
      const done = new Promise(r => { session.resolve = r; });
      try { await chrome.debugger.sendCommand({ tabId }, 'Tracing.end'); }
      catch (e) { traceSessions.delete(tabId); throw e; }
      const finished = await Promise.race([done.then(() => true), sleep(40000).then(() => false)]);
      traceSessions.delete(tabId);
      const summary = analyzeTrace(session.events, session.truncated);
      if (!summary) return err('Trace contained no renderer main-thread events for this tab');
      return ok([{ type: 'text', text: summary + (finished ? '' : '\n(trace flush timed out; results may be partial)') }]);
    }
    return err(`Unknown action: ${action}`);
  } catch (e) { return err(e.message); }
}

const { toolEmulateDevice, toolEmulateNetwork, toolEmulateGeo } = createEmulateTools({ chrome, ok, err, ensureCdp, emulatedTabs, networkPresets: NETWORK_PRESETS });

const { toolJavascript, toolGetPageText, toolFileUpload, toolFindTextTarget, toolInspectForm } = createPageTools({
  chrome, ok, err, ensureCdp, ensureCs, runInRefFrame, getElemCoords, sleep, frameContexts,
});

// computer 拆出的顶层工具；resolveClickPoint / dispatchClick / takeScreenshot 同时供 computer 复用
const {
  toolScreenshot, toolClick, toolSleep,
  resolveClickPoint, dispatchClick, takeScreenshot,
} = createComputerTools({
  chrome, ok, err, ensureCdp, ensureCs, getElemCoords, refNotFound, toCss,
  captureScreenshot, shotScale, setDialogMode, clearDialogMode, appendDialogNotes, sleep,
  findTextTarget: toolFindTextTarget,
  waitForText: (tabId, text) => toolWaitFor({ tabId, condition: 'element', text }),
});

const TOOL_MAP = {
  performance: toolPerformance,
  emulate_device: toolEmulateDevice, emulate_network: toolEmulateNetwork, emulate_geo: toolEmulateGeo,
  computer: toolComputer, read_page: toolReadPage, find: toolFind,
  screenshot: toolScreenshot, click: toolClick, sleep: toolSleep,
  form_input: toolFormInput, form_input_multi: toolFormInputMulti, navigate: toolNavigate,
  javascript_tool: toolJavascript, get_page_text: toolGetPageText, inspect_form: toolInspectForm,
  file_upload: toolFileUpload, resize_window: toolResizeWindow,
  read_console_messages: toolReadConsole,
  network_list: toolNetworkList, network_detail: toolNetworkDetail,
  network_wait: toolNetworkWait, network_contract: toolNetworkContract, request_replay: toolRequestReplay,
  tabs_list: toolTabsList, tab_create: toolTabCreate, tab_close: toolTabClose,
  tab_activate: toolTabActivate, tab_reload: toolTabReload,
  tab_duplicate: toolTabDuplicate, tab_group: toolTabGroup, tab_workspace: toolTabWorkspace,
  storage: toolStorage,
  intercept_add: intercept.intercept_add, intercept_list: intercept.intercept_list, intercept_remove: intercept.intercept_remove,
  wait_for: toolWaitFor, handle_dialog: toolHandleDialog, save_pdf: toolSavePdf,
  cookies: toolCookies, downloads: toolDownloads,
  state: toolState,
  record_start: toolRecordStart, record_stop: toolRecordStop, record_list: toolRecordList,
  record_run: toolRecordRun, record_delete: toolRecordDelete,
  record_export_gif: toolRecordExportGif, record_export_json: toolRecordExportJson,
};

// wait_for/downloads 的长超时工具放宽 WS 层兜底（relay 侧另有逐工具超时）
// record_run 内部逐 tool 分发，回放的整体超时由 EXT_TOOL_TIMEOUTS.record_run 兜底
const EXT_TOOL_TIMEOUTS = { wait_for: 135000, downloads: 620000, save_pdf: 70000, performance: 70000, record_run: 300000, network_wait: 125000, record_stop: 120000 };

// ── Response helpers ──────────────────────────────────────────────────────────
function ok(content) { return { content }; }
function err(msg) { return { content:[{type:'text',text:`Error: ${msg}`}], isError:true }; }

// MCP 形态 → popup 形态：popup 只认 { error? } 加各操作自己的字段。
// 成功时取首个 text 项作为 detail，失败（isError）时把它转成 error 字符串——
// 少了这一层，popup 的 `if (res.error)` 永远不命中，报错也会弹成功提示。
function mcpToPopup(result) {
  if (!result) return { error: '后台无响应' };
  const text = (result.content || []).filter(c => c?.type === 'text').map(c => c.text).join('\n');
  if (result.isError) return { error: text.replace(/^Error:\s*/, '') || '操作失败' };
  return { ok: true, detail: text };
}

// 同一标签页的写操作串行执行；读操作与 handle_dialog 不排队（manual 弹窗会卡住持锁的点击）
// click 是拆出的顶层写工具，与 computer 的点击 action 同级排队
const QUEUED_ACTIONS = new Set(['left_click','right_click','double_click','triple_click',
  'type','key','scroll','scroll_to','left_click_drag','hover','click']);
const QUEUED_TOOLS = new Set(['form_input', 'form_input_multi', 'navigate', 'file_upload', 'javascript_tool', 'tab_reload']);
// 录制工具会话内保持状态，与其他写操作串行避免交叉。
// record_run 也必须整体入队：它的 replayStep 是直接函数调用 toolClick/toolFormInput，
// 并不经过 handleMessage 里的 tabQueue.run 包装（旧注释声称"逐步分发到队列工具"与实现
// 相反）。不整体排队的话，回放期间的点击/填表会与同 tab 上模型并发发起的写操作互相踩踏。
const QUEUED_RECORD_TOOLS = new Set(['record_start', 'record_stop', 'record_run']);
const STORAGE_WRITE_ACTIONS = new Set(['set', 'remove', 'clear']);

function isQueuedCall(tool, args) {
  if (!Number.isInteger(args?.tabId)) return false;
  if (tool === 'computer') return QUEUED_ACTIONS.has(args.action);
  if (tool === 'click') return true;
  if (tool === 'storage') return STORAGE_WRITE_ACTIONS.has(args.action);
  if (QUEUED_RECORD_TOOLS.has(tool)) return true;
  return QUEUED_TOOLS.has(tool);
}

// ── Message router ────────────────────────────────────────────────────────────
async function handleMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }

  if (msg.method === 'ping') { sendMsg({method:'pong'}); return; }
  // requestFromRelay 发出的 flow/* 请求由 relay 以 {id, result} 回执，在此结算 pending
  if (typeof msg.id === 'number' && !msg.method && relayPending.size) {
    const pending = relayPending.get(msg.id);
    if (pending) {
      relayPending.delete(msg.id);
      clearTimeout(pending.timer);
      pending.resolve(msg.result);
      return;
    }
  }
  if (msg.method === 'tools/discover') {
    sendMsg({id:msg.id, result:{tools:Object.keys(TOOL_MAP).map(name=>({name}))}}); return;
  }
  // 开发期自重启：磁盘上的扩展代码更新后，靠这个通道让 Chrome 重新加载本扩展，
  // 不必再让用户手动去 chrome://extensions 点按钮（自动化点击实测不可靠）。
  // 先回执再重启，避免调用方拿到连接被切断的报错。
  if (msg.method === 'extension/reload') {
    sendMsg({id:msg.id, result:{content:[{type:'text',text:'Reloading extension; it will reconnect to the relay in a moment.'}]}});
    setTimeout(() => { try { chrome.runtime.reload(); } catch {} }, 100);
    return;
  }
  if (msg.method === 'tools/invoke' && typeof msg.id === 'number') {
    const tool = msg.params?.tool;
    const args = msg.params?.arguments ?? {};
    const handler = TOOL_MAP[tool];
    if (!handler) {
      sendMsg({id:msg.id, error:{code:'BAD_REQUEST',message:`Unknown tool: ${tool}`}}); return;
    }
    try {
      const run = () => withTimeout(handler(args), EXT_TOOL_TIMEOUTS[tool] ?? TOOL_TIMEOUT, tool);
      const result = isQueuedCall(tool, args) ? await tabQueue.run(args.tabId, run) : await run();
      sendMsg({id:msg.id, result});
    } catch(e) {
      sendMsg({id:msg.id, error:{code:'INTERNAL_ERROR',message:e.message||String(e)}});
    }
    return;
  }
  // relay 发来的 record_* 专用 method（schema 校验与超时在 relay 侧完成）。
  // record_delete 已由 relay 本地处理（handleRecordLocal），不会再下发到扩展，
  // 故不在此映射——popup 的删除走 RECORD_POPUP_HANDLERS 的独立路径。
  const RECORD_RELAY_METHODS = {
    'record/start': 'record_start', 'record/stop': 'record_stop',
    'record/run': 'record_run',
  };
  const recordTool = RECORD_RELAY_METHODS[msg.method];
  if (recordTool && typeof msg.id === 'number') {
    try {
      const run = () => withTimeout(TOOL_MAP[recordTool](msg.params ?? {}),
        EXT_TOOL_TIMEOUTS[recordTool] ?? TOOL_TIMEOUT, recordTool);
      const result = isQueuedCall(recordTool, msg.params ?? {})
        ? await tabQueue.run(msg.params?.tabId, run) : await run();
      sendMsg({id:msg.id, result});
    } catch (e) {
      sendMsg({id:msg.id, error:{code:'INTERNAL_ERROR',message:e.message||String(e)}});
    }
    return;
  }
  // 流程数据通道：relay 收到后以 {id, result} 回执，由 requestFromRelay 结算
}

// relay 用 {id, method, params} + 响应 {id, result} 的模式对讲（bridge.sendToExtension）。
// 流程数据（列表/内容）存在 relay 的 flows-store 里，record_list/record_run 经此拉取。
let relayRequestId = 0;
const relayPending = new Map(); // id -> { resolve, reject, timer }

function requestFromRelay(method, params, timeoutMs = 8000) {
  const id = ++relayRequestId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      relayPending.delete(id);
      reject(new Error(`relay did not answer ${method} within ${timeoutMs}ms`));
    }, timeoutMs);
    relayPending.set(id, { resolve, reject, timer });
    sendMsg({ id, method, params: params ?? {} });
  });
}

// ── Chrome event listeners ────────────────────────────────────────────────────
chrome.debugger.onEvent.addListener((src, method, params) => {
  const tabId = src.tabId; if (!tabId) return;
  if (method === 'Fetch.requestPaused') { intercept.handlePaused(tabId, params); return; }
  // 子 frame 的 JS 求值需要它的主世界上下文 id；Runtime.enable 后 CDP 会持续推送
  if (method === 'Runtime.executionContextCreated') {
    const c = params.context ?? {};
    const frameId = c.auxData?.frameId;
    if (frameId === undefined) return;
    let list = frameContexts.get(tabId);
    if (!list) { list = []; frameContexts.set(tabId, list); }
    const entry = { id: c.id, frameId, isDefault: c.auxData?.isDefault === true, name: c.name || '' };
    const i = list.findIndex((x) => x.id === c.id);
    if (i >= 0) list[i] = entry; else list.push(entry);
    return;
  }
  if (method === 'Runtime.executionContextDestroyed') {
    const list = frameContexts.get(tabId);
    if (!list) return;
    const i = list.findIndex((x) => x.id === params.executionContextId);
    if (i >= 0) list.splice(i, 1);
    if (!list.length) frameContexts.delete(tabId);
    return;
  }
  if (method === 'Runtime.executionContextsCleared') { frameContexts.delete(tabId); return; }
  if (method.startsWith('Tracing.')) {
    const trace = traceSessions.get(tabId);
    if (!trace) return;
    if (method === 'Tracing.dataCollected') {
      for (const ev of params.value || []) {
        if (trace.events.length >= MAX_TRACE_EVENTS) { trace.truncated = true; break; }
        trace.events.push(ev);
      }
    } else if (method === 'Tracing.tracingComplete') trace.resolve?.();
    return;
  }
  const buf = tabBuf(tabId);

  if (method === 'Runtime.consoleAPICalled') {
    const args = (params.args||[]).map(a=>
      a.type==='string'||a.type==='number'||a.type==='boolean' ? String(a.value)
      : a.type==='undefined' ? 'undefined'
      : a.type==='object' ? JSON.stringify(a.value??a.preview??null)
      : String(a.value??a.description??'')
    ).join(' ');
    buf.console.push({type:params.type||'log', args, timestamp:params.timestamp?params.timestamp*1000:Date.now()});
    if (buf.console.length > 1000) buf.console.shift();
  }

  if (method === 'Network.requestWillBeSent') buf.network.onRequest(params, Date.now());
  else if (method === 'Network.requestWillBeSentExtraInfo') buf.network.onExtraInfo(params);
  else if (method === 'Network.responseReceived') buf.network.onResponse(params);
  else if (method === 'Network.loadingFinished') buf.network.onFinished(params);
  else if (method === 'Network.loadingFailed') buf.network.onFailed(params);

  if (method === 'Page.javascriptDialogOpening') {
    const dbuf = tabBuf(tabId).dialogs;
    dbuf.push({ type: params.type, message: params.message || '', ts: Date.now(), answered: false });
    if (dbuf.length > 20) dbuf.shift();
    const mode = dialogModes.get(tabId) || 'accept';
    if (mode !== 'manual') {
      chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: mode === 'accept' }).catch(() => {});
      const last = dbuf[dbuf.length - 1];
      if (last && !last.answered) last.answered = true;
    }
  }
});

chrome.debugger.onDetach.addListener(src => {
  if (src.tabId) {
    cdpReady.delete(src.tabId); traceSessions.delete(src.tabId); emulatedTabs.delete(src.tabId);
    frameContexts.delete(src.tabId);
    intercept.handleDetach(src.tabId);
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  tabQueue.clear(tabId);
  traceSessions.delete(tabId);
  emulatedTabs.delete(tabId);
  recordingSessions.delete(tabId);
  intercept.handleTabRemoved(tabId);
  tabEventBuffers.delete(tabId);
  shotScale.delete(tabId);
  cdpReady.delete(tabId);
  frameContexts.delete(tabId);
  dialogModes.delete(tabId); // 与其余状态容器一同回收，避免长会话下无限增长
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') {
    // 录制中检测到导航：自动补 navigate + wait_for 两步（URL 由 info.url 或 tabs.get 兜底取）
    const session = recordingSessions.get(tabId);
    if (session) {
      const url = info.url || null;
      const pushNavigate = (navUrl) => {
        session.steps.push({ tool: 'navigate', args: { url: navUrl }, note: `打开 ${navUrl}`, ts: Date.now() });
        session.steps.push({ tool: 'wait_for', args: { condition: 'network_idle', timeoutMs: 10000 }, note: '等待页面加载', ts: Date.now() });
        session.lastEventAt = Date.now();
      };
      if (url) pushNavigate(url);
      else chrome.tabs.get(tabId).then(t => { if (t?.url) pushNavigate(t.url); }).catch(() => {});
    }
    // trace 与 emulate 覆盖依赖同一个调试会话，加载期间不能断开，否则 reload 压测会丢数据
    if (traceSessions.has(tabId) || emulatedTabs.has(tabId) || interceptStore.isActive(tabId)) return;
    // 页面开始加载时 CDP 会话失效，需重新附加
    cdpDetach(tabId).catch(() => {});
  }
});

// 录制期间的 frame 加载完成 → 补注入并重新激活 recorder（见 reinjectRecorder）。
// onUpdated 只对主框架的 status 变化触发，拿不到子 frame；webNavigation.onCompleted
// 逐 frame 触发，同时覆盖「主框架导航」与「录制中新出现的 iframe」两种丢录场景。
// 重复激活是安全的：recorder.js 的 __recorder/__recorderPrepared 守卫防重复注册，
// start() 只是替换 handler；未录制时 reinjectRecorder 首行即返回。
chrome.webNavigation.onCompleted.addListener((details) => {
  reinjectRecorder(details.tabId, details.frameId);
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  // content script 的录制事件上报（各 frame 的 __recorder 转发）
  if (msg?.type === 'recorder:event') {
    handleRecorderEvent(msg.tabId, msg.record);
    reply({ ok: true });
    return false;
  }
  // popup 的录制面板入口：复用 record_* 工具 handler，但必须经适配层转换返回形态。
  // popup 消费 {error?, stepsCount?, flows?, downloadUrl?}，而 record_* 工具返回 MCP 形态
  // {content, isError}——直接把 MCP 结果丢给 popup 会让 res.error/res.flows/res.stepsCount
  // 全 undefined：handler 报错时 popup 仍显示成功、流程列表恒为空、步数恒为 0。
  // popup 消息参数平铺在 msg 上（tabId/name/...），与工具参数形状一致，故 args = msg.args || msg。
  const RECORD_POPUP_HANDLERS = {
    'record:start': async (args) => mcpToPopup(await toolRecordStart(args)),
    'record:run': async (args) => mcpToPopup(await toolRecordRun(args)),
    'record:delete': async (args) => mcpToPopup(await toolRecordDelete(args)),
    'record:cancel': async (args) => mcpToPopup(await toolRecordCancel(args)),
    'record:list': async () => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return { error: 'Relay 未连接，流程数据在 relay 侧' };
      try {
        return { ok: true, flows: await fetchFlows() };
      } catch (e) {
        return { error: e.message };
      }
    },
    'record:stop': async (args) => {
      const result = await toolRecordStop(args);
      const popupReply = mcpToPopup(result);
      if (popupReply.error) return popupReply;
      // popup 路径不经 relay MCP，落盘必须在这里 await flow/save 拿真实回执，
      // 否则会显示"已保存"但文件根本不存在（旧实现的 bug）。
      const saveFlow = result.saveFlow;
      if (!saveFlow) return { ...popupReply, stepsCount: 0 };
      // saveGif=false 时丢弃已抓的帧只存步骤（captureGif 在 start 时已定，这里控制是否保留 GIF）
      const payload = args.saveGif === false ? { ...saveFlow, frames: [] } : saveFlow;
      try {
        await requestFromRelay('flow/save', { saveFlow: payload, saveTo: args.saveTo ?? null }, 60000);
      } catch (e) {
        return { error: `录制已停止但保存失败：${e.message}` };
      }
      return { ...popupReply, stepsCount: payload.flow?.steps?.length ?? 0 };
    },
    'record:exportGif': async (args) => {
      const result = await toolRecordExportGif(args);
      const popupReply = mcpToPopup(result);
      if (popupReply.error) return popupReply;
      return { ...popupReply, downloadUrl: result.downloadUrl };
    },
  };
  const popupHandler = RECORD_POPUP_HANDLERS[msg?.type];
  if (popupHandler) {
    Promise.resolve(popupHandler(msg.args || msg))
      .then(reply)
      .catch((e) => reply({ error: e?.message || String(e) }));
    return true; // 异步 sendResponse
  }
  if (msg.type === 'record:getState') {
    reply(recordingState(msg.tabId ?? msg.args?.tabId));
    return false;
  }
  if (msg.type === 'getStatus') {
    reply({
      connected: ws?.readyState === WebSocket.OPEN,
      relayUrl: RELAY_URL,
      reconnectAttempt,
    });
  }
  // 立即触发重连：清除待执行的定时器，重置 stopped 标志，发起新连接
  if (msg.type === 'reconnect') {
    stopped = false;
    if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    connect();
    reply({ ok: true });
  }
  return false;
});

// ── Keepalive ─────────────────────────────────────────────────────────────────
// Service Worker 被回收后没有页面事件就不会重连 relay；周期闹钟把它唤醒，监听器必须在顶层同步注册
function ensureConnected() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (reconnectTimer !== null) return;
  connect();
}
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'keepalive') ensureConnected(); });
chrome.runtime.onStartup.addListener(ensureConnected);
chrome.runtime.onInstalled.addListener(ensureConnected);

// ── Boot ──────────────────────────────────────────────────────────────────────
connect();

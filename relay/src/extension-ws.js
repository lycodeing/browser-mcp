/**
 * extension-ws.js
 * WebSocket server 监听扩展连接 (:16789)
 *
 * 握手来源校验：WebSocket 不受同源策略约束，本机浏览器里打开的任意网页都能
 * new WebSocket('ws://127.0.0.1:16789') 连上来冒充扩展，接收全部工具调用参数
 * （cookies/storage 明文、截图 base64）并伪造返回结果。
 *
 * 校验策略（刻意选"零误杀"而非"严格白名单"）：
 *   - Origin 存在且不是 chrome-extension:// → 拒绝。恶意网页的 Origin 由浏览器强制
 *     写入、JS 无法删除或伪造（属 forbidden header），drive-by 攻击必然命中这条。
 *   - Origin 缺失 → 放行并记日志。Chrome 对 host_permissions 已授权的主机（本扩展的
 *     <all_urls> 覆盖 127.0.0.1）在部分请求上不发 Origin，MV3 service worker 的
 *     WebSocket 握手是否带 Origin 未经真机验证；若一律拒绝，真扩展可能被挡在门外。
 *   - 确认扩展握手实际发送的 Origin 后（见 connection 日志），可设
 *     BROWSER_MCP_STRICT_ORIGIN=1 收紧为"缺失也拒绝"。
 * 只做来源校验，不引入 token/密钥类认证机制（按项目准则安全设计从简）。
 */

import { WebSocketServer } from 'ws';
import {
  setExtensionWs,
  clearExtensionWs,
  getExtensionWs,
  handleExtensionMessage
} from './bridge.js';

const PING_INTERVAL = 20000;
// 录制帧载荷可达数十 MB（每帧 base64）。默认 100 MiB 上限一旦被触发就是 1006 断连、
// 整段录制成果丢失，故放宽并配日志；真正的防线是扩展侧的帧数上限（见 recorder）。
const MAX_PAYLOAD = 256 * 1024 * 1024;
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-z]{32}$/i;
const STRICT_ORIGIN = process.env.BROWSER_MCP_STRICT_ORIGIN === '1';

/**
 * 握手来源判定：返回 null 表示放行，否则返回拒绝原因。
 * 导出供测试直接断言各类 Origin 的判定结果。
 */
export function checkOrigin(origin) {
  if (typeof origin === 'string' && EXTENSION_ORIGIN.test(origin)) return null;
  // 网页发起的握手一定带自己的 Origin（JS 无法删除该头）——这是要挡的目标
  if (typeof origin === 'string' && origin !== '') {
    return `rejected origin ${JSON.stringify(origin)}; only chrome-extension:// is allowed`;
  }
  if (STRICT_ORIGIN) return 'rejected connection without Origin header (strict mode)';
  return null;
}

export function startExtensionWsServer(port = 16789) {
  const wss = new WebSocketServer({ port, host: '127.0.0.1', maxPayload: MAX_PAYLOAD });

  wss.on('listening', () => {
    console.log(`[Relay] Extension WS server listening on ws://127.0.0.1:${port}`);
    if (STRICT_ORIGIN) console.log('[Relay] Strict Origin check enabled (missing Origin is rejected)');
  });

  wss.on('connection', (ws, req) => {
    const origin = req.headers?.origin;
    const reason = checkOrigin(origin);
    if (reason) {
      console.warn(`[Relay] Extension connection ${reason}`);
      ws.close(1008, 'unauthorized'); // 1008 = policy violation
      return;
    }
    // 打出实际收到的 Origin：用于确认扩展握手形态，之后可决定是否开 STRICT_ORIGIN
    console.log('[Relay] Extension connected:', req.socket.remoteAddress,
      `origin=${origin ? JSON.stringify(origin) : '(none)'}`);

    // 同一时间只保留最新一个扩展连接，且旧连接必须显式 terminate：只覆盖引用的话，
    // 旧 socket 的 ping 定时器会继续给它续命（对端进程还活着就一直回 pong），而它的
    // message handler 仍接在共享的 handleExtensionMessage 上——两侧请求 id 都从 1
    // 递增，旧扩展的回包可能命中新连接发出的 pending 请求，造成响应串线。
    const previous = getExtensionWs();
    if (previous) {
      console.log('[Relay] Replacing previous extension connection (terminating old socket)');
      try { previous.terminate(); } catch { /* 已断开则忽略 */ }
    }
    setExtensionWs(ws);

    // 发送工具列表给扩展（扩展可据此做自检）
    ws.send(JSON.stringify({ method: 'ping' }));

    let pongPending = false;
    const pingTimer = setInterval(() => {
      if (ws.readyState !== ws.OPEN) return;
      // 上一轮 ping 仍未收到 pong → 扩展可能卡死，主动终止连接
      if (pongPending) {
        console.log('[Relay] Extension pong timeout, terminating connection');
        ws.terminate();
        return;
      }
      ws.send(JSON.stringify({ method: 'ping' }));
      pongPending = true;
    }, PING_INTERVAL);

    ws.on('message', (data) => {
      const str = data.toString();
      // pong 在此拦截，重置待定状态；其余消息交给 bridge 处理
      try {
        const msg = JSON.parse(str);
        if (msg.method === 'pong') { pongPending = false; return; }
      } catch {}
      handleExtensionMessage(str);
    });

    ws.on('close', (code, closeReason) => {
      console.log(`[Relay] Extension disconnected: ${code} ${closeReason}`);
      clearInterval(pingTimer);
      // clearExtensionWs 内部做同一性检查：被顶替的旧连接关闭时不会误清新连接
      clearExtensionWs(ws);
    });

    ws.on('error', (err) => {
      console.error('[Relay] Extension WS error:', err.message);
    });
  });

  wss.on('error', (err) => {
    console.error('[Relay] Extension WS server error:', err.message);
  });

  return wss;
}

export { MAX_PAYLOAD };

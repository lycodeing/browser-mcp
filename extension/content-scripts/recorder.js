// content-scripts/recorder.js
// Exposes globalThis.__recorder
// 操作录制器：document 捕获阶段拦截 click/input/keydown/change/submit，
// 事件归一为 { type, step } 上报给 handler（background 注入的转发闭包，经
// chrome.runtime.sendMessage 送回后台）。每个 frame 独立运行一份，
// 子 frame 的 frameId 由 background 在注入时通过 start 参数传入。

(function () {
  if (globalThis.__recorder) return;

  // keydown 只录导航键：普通字符输入已由 input 事件覆盖
  const NAV_KEYS = new Set(['Enter', 'Tab', 'Escape',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
  const INPUT_DEBOUNCE_MS = 300;
  const HIGHLIGHT_MS = 2000;
  // target 文本字段的截断上限。必须与回放侧的搜索/比较口径一致：
  // page-bridge.js 的 searchElements 返回的 text 截到同样长度，background.js 的
  // findElementByTarget 做全等比较——两侧不一致时，超过较短上限的长 label
  // （长链接、长 aria-label）第一级 text 定位必然失败。改这里要同步改那两处。
  const TARGET_TEXT_CAP = 100;

  let isRecording = false;
  let onEvent = null;
  // pendingInput:{ step, timer } | null —— 同一元素的连续 input 300ms 静默后只发一次
  let pendingInput = null;
  let lastInputEl = null;
  // IME 组合进行中（compositionstart..end）：期间不录 input/keydown，避免拼音中间态成步。
  // 复位不能只靠 compositionend：用户在组合中直接点击别处（blur）、或某些 IME/浏览器
  // 不补发 compositionend 时，composing 会永久为 true，此后所有 input/keydown 都被静默
  // 吞掉（评审实证的 I3：录制无声失效）。因此加超时兜底与点击复位。
  let composing = false;
  let composingSince = 0;
  // 组合状态最长挂起时间：正常 IME 组合远短于此（几秒级），超时即认为组合已非正常结束
  const COMPOSING_TIMEOUT_MS = 30_000;

  /** 组合是否仍在有效期内（超时就当作已结束，不再吞事件） */
  function isComposingNow() {
    if (!composing) return false;
    if (Date.now() - composingSince > COMPOSING_TIMEOUT_MS) {
      composing = false; // 超时兜底：IME 很可能没补发 compositionend
      return false;
    }
    return true;
  }

  /** 结束组合状态（compositionend / 超时 / 点击切换焦点时统一走这里） */
  function endComposing() {
    composing = false;
    composingSince = 0;
  }

  // ── 元素识别 ────────────────────────────────────────────────────────────────

  function isInteractive(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    return tag === 'a' || tag === 'button' || tag === 'input' || tag === 'select'
      || tag === 'textarea' || tag === 'form' || tag === 'label'
      || el.getAttribute('tabindex') != null || el.isContentEditable === true
      || el.getAttribute('role') != null;
  }

  function normText(s) {
    // 用页面侧共享的归一（剔零宽字符/PUA + 折叠空白 + well-formed），口径必须与
    // page-bridge.js 的 searchElements 完全一致：回放时 background.js 拿录制存的
    // target.text 与搜索结果 it.text 做全等比较，归一规则不同则长文本永远比不上。
    return globalThis.__textUtils
      ? globalThis.__textUtils.normText(s)
      : (s || '').replace(/\s+/g, ' ').trim();
  }

  // 码点安全截断，与 lib/text.js 的 safeSlice 等价
  function clip(s, max) {
    return globalThis.__textUtils
      ? globalThis.__textUtils.safeSlice(normText(s), max)
      : normText(s).slice(0, max);
  }

  // 从 tag 推断语义 role，与 accessibility-tree 的映射保持一致方向
  function inferRole(tag, el) {
    if (tag === 'input') {
      const t = (el.type || '').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
      return 'textbox';
    }
    const map = {
      a: 'link', button: 'button', select: 'combobox', textarea: 'textbox',
      img: 'img', form: 'form', nav: 'navigation', main: 'main',
      h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading',
      h5: 'heading', h6: 'heading', ul: 'list', ol: 'list', li: 'listitem',
      table: 'table', header: 'banner', footer: 'contentinfo', dialog: 'dialog',
    };
    return map[tag] || tag;
  }

  // ── cssPath 构建 ────────────────────────────────────────────────────────────
  // 从元素向上逐层取 tag，同级存在多个相同 tag 时加 :nth-of-type(n)（按自己在
  // 同 tag 兄弟中的序号），遇 id 用 #id 并停止，最多 8 层。
  // 必须用 nth-of-type 而非 nth-child：sameIndex 数的是同 tag 兄弟，nth-child 数的
  // 是全部兄弟，父元素子节点 tag 混合时后者会匹配到错误元素（甚至匹配不到）。
  function buildCssPath(el) {
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 8; depth++) {
      if (cur === document.body || cur === document.documentElement) {
        parts.unshift(cur.tagName.toLowerCase());
        break;
      }
      if (cur.id) {
        parts.unshift(`#${cur.id}`);
        break;
      }
      let part = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (parent) {
        let sameIndex = -1;
        let sameCount = 0;
        for (const child of parent.children) {
          if (child.tagName === cur.tagName) {
            sameCount++;
            if (child === cur) sameIndex = sameCount;
          }
        }
        if (sameCount > 1) part += `:nth-of-type(${sameIndex})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  }

  // ── target 描述 ─────────────────────────────────────────────────────────────

  function buildTargetDescriptor(el) {
    const tag = el.tagName.toLowerCase();
    const desc = { tag };

    // clip = normText（与 page-bridge 同口径归一）+ 码点安全截断。emoji/CJK 扩展 B
    // 字符落在截断点时不留半个代理对，否则序列化进 flows JSON 会变 U+FFFD。
    const text = clip(el.innerText || el.textContent, TARGET_TEXT_CAP);
    if (text) desc.text = text;

    const aria = clip(el.getAttribute('aria-label') || el.getAttribute('title'), TARGET_TEXT_CAP);
    if (aria) desc.ariaLabel = aria;

    const ph = clip(el.getAttribute('placeholder'), TARGET_TEXT_CAP);
    if (ph) desc.placeholder = ph;

    const explicitRole = el.getAttribute('role');
    if (explicitRole) desc.role = normText(explicitRole);
    else desc.role = inferRole(tag, el);

    desc.cssPath = buildCssPath(el);

    if (typeof globalThis.__recorderFrameId === 'number') {
      desc.frameId = globalThis.__recorderFrameId;
    }
    return desc;
  }

  // ── 步骤归一 ────────────────────────────────────────────────────────────────
  // input/change → form_input（密码值脱敏）；click → click；
  // Enter → key（提交表单语义优先）；其余导航键 → key；submit → key Enter 兜底。
  function buildStep(e, el, target) {
    const ts = Date.now();
    const tag = el.tagName.toLowerCase();

    if (e.type === 'input' || e.type === 'change') {
      // 密码与秘密字段（type=text 的验证码/票据/PIN 等）记占位符而非明文：值不进
      // flows JSON、不进 GIF、不进模型上下文。回放时由调用方通过 record_run 的
      // variables 注入实值（S16，参考 Stagehand 的 %variableName% 机制）。旧流程里的
      // '<REDACTED>' 仍被 record_run 识别为同一语义，保持向后兼容。
      const isPassword = el.type === 'password';
      const isSecret = !isPassword && globalThis.__textUtils?.isSecretField?.(el);
      const fieldName = el.name || (el.getAttribute && el.getAttribute('name')) || el.id || '';
      const secretName = String(fieldName).replace(/\W+/g, '_').replace(/^_+|_+$/g, '');
      const value = isPassword ? '{{password}}'
        : isSecret ? `{{${secretName || 'secret'}}}`
        : String(el.value != null ? el.value : '');
      const label = target.placeholder || target.ariaLabel || target.text || tag;
      const secretNote = isPassword ? '（密码，回放时注入）' : isSecret ? '（秘密字段，回放时注入）' : '';
      return {
        type: 'input',
        step: {
          tool: 'form_input',
          args: { target, value },
          note: `填写「${label}」${secretNote}`,
          ts,
        },
      };
    }

    if (e.type === 'click') {
      const label = target.text || target.ariaLabel || target.tag;
      return {
        type: 'click',
        step: { tool: 'click', args: { target }, note: `点击「${label}」`, ts },
      };
    }

    if (e.type === 'submit') {
      return { type: 'click', step: { tool: 'key', args: { key: 'Enter' }, note: '提交表单', ts } };
    }

    // keydown
    if (tag === 'form' && e.key === 'Enter') {
      return { type: 'keydown', step: { tool: 'key', args: { key: 'Enter' }, note: '提交表单', ts } };
    }
    const noteNames = { Enter: '按 Enter', Tab: '按 Tab', Escape: '按 Escape',
      ArrowUp: '按 ArrowUp', ArrowDown: '按 ArrowDown',
      ArrowLeft: '按 ArrowLeft', ArrowRight: '按 ArrowRight' };
    return {
      type: 'keydown',
      step: { tool: 'key', args: { key: e.key }, note: noteNames[e.key] || `按 ${e.key}`, ts },
    };
  }

  function emit(record) {
    try {
      if (onEvent) onEvent(record);
    } catch { /* handler 异常不能打断录制 */ }
  }

  function flushPendingInput() {
    if (!pendingInput) return;
    clearTimeout(pendingInput.timer);
    const step = pendingInput.step;
    pendingInput = null;
    lastInputEl = null;
    emit(step);
  }

  function debounceInput(step) {
    if (pendingInput) clearTimeout(pendingInput.timer);
    pendingInput = {
      step,
      timer: setTimeout(() => {
        const s = pendingInput?.step;
        pendingInput = null;
        lastInputEl = null;
        if (s) emit(s);
      }, INPUT_DEBOUNCE_MS),
    };
  }

  function handleEvent(e) {
    if (!isRecording || !onEvent) return;
    if (e.target == null || e.target.nodeType !== 1) return;

    if (e.type === 'keydown') {
      if (!NAV_KEYS.has(e.key)) return;
      // IME 组合中的按键不是用户意图：选词 Enter（确认候选）、取消 Escape 都会到这里。
      // keyCode 229 是组合期间的固定哨兵值，isComposing 在部分浏览器滞后，两者都查。
      if (e.isComposing || e.keyCode === 229 || isComposingNow()) return;
      const el = e.target;
      const tag = el.tagName.toLowerCase();
      if (!isInteractive(el)) return;
      // 输入框里的 Enter 表达的是"提交/确认"，由所在 form 的 submit 事件兜底，
      // 这里只录纯导航键（Tab/Escape/方向键）与非输入元素上的 Enter。
      if (e.key === 'Enter' && (tag === 'input' || tag === 'textarea')) return;
      flushPendingInput();
      const target = buildTargetDescriptor(el);
      emit(buildStep(e, el, target));
      return;
    }

    if (e.type === 'submit') {
      if (e.target.tagName.toLowerCase() !== 'form') return;
      flushPendingInput();
      const target = buildTargetDescriptor(e.target);
      emit(buildStep(e, e.target, target));
      return;
    }

    if (e.type === 'input' || e.type === 'change') {
      const el = e.target;
      const tag = el.tagName.toLowerCase();
      if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return;
      if (e.type === 'change' && tag !== 'select') return; // input 事件已覆盖，change 只兜底 select
      // IME 组合中（拼音选词）不录，由 compositionend 统一录最终值
      if (e.isComposing || isComposingNow()) return;
      queueInputStep(el, e.type);
      return;
    }

    if (e.type === 'click') {
      // 点击别处意味着组合输入已结束（无论 IME 是否补发 compositionend）——
      // 必须在这里复位，否则组合中点击其他元素后，录制会一直停在挂起状态（I3）。
      if (composing) endComposing();
      handleClick(e.target);
    }
  }

  // input/change 的录制入口，compositionend 也复用（部分浏览器组合结束后不再补发 input）
  function queueInputStep(el, eventType) {
    // 换了输入框：上一笔立即发出，避免 debounce 吞掉非连续输入
    if (pendingInput && lastInputEl && lastInputEl !== el) flushPendingInput();
    lastInputEl = el;
    const target = buildTargetDescriptor(el);
    debounceInput(buildStep({ type: eventType || 'input' }, el, target));
  }

  // 点击录制：目标非交互时上溯最近的可交互祖先（label 包 input、span 套 button）。
  // 不能用 spread 事件对象重入 handleEvent——真实 DOM Event 的 type/key 都是原型
  // getter，{...e} 只复制自有属性，重入后 e.type 为 undefined、所有分支落空，
  // 「文本包在子元素里」这类最常见结构的点击会被整类静默丢弃。
  function handleClick(el) {
    if (!el || el.nodeType !== 1) return;
    if (!isInteractive(el)) {
      let anc = el.parentElement;
      for (let i = 0; anc && i < 5 && !isInteractive(anc); i++) anc = anc.parentElement;
      if (!anc || !isInteractive(anc)) return;
      el = anc;
    }
    flushPendingInput();
    const target = buildTargetDescriptor(el);
    emit(buildStep({ type: 'click' }, el, target));
  }

  // IME 组合状态：compositionstart 到 compositionend 之间挂起 input 录制，
  // 否则选词停顿超过 debounce 窗口会把拼音中间态录成独立步骤。
  function handleComposition(e) {
    if (e.type === 'compositionstart') { composing = true; composingSince = Date.now(); return; }
    if (e.type !== 'compositionend') return;
    endComposing();
    if (!isRecording || !onEvent) return;
    const el = e.target;
    if (!el || el.nodeType !== 1) return;
    const tag = el.tagName.toLowerCase();
    if (tag !== 'input' && tag !== 'textarea') return;
    queueInputStep(el, 'input');
  }

  // ── 高亮注入 ────────────────────────────────────────────────────────────────
  // 截 GIF 帧前调用：红框标记点击位置、绿框标记输入位置，2 秒后自行消失。

  function ensureHighlightStyle() {
    if (document.getElementById('__bmcp-recorder-style')) return;
    const style = document.createElement('style');
    style.id = '__bmcp-recorder-style';
    style.textContent = '@keyframes __bmcp-highlight-fade{0%{opacity:1}60%{opacity:.85}100%{opacity:0}}';
    (document.head || document.documentElement).appendChild(style);
  }

  function injectHighlight(elOrRect, type) {
    let rect;
    if (elOrRect && typeof elOrRect.getBoundingClientRect === 'function') {
      const r = elOrRect.getBoundingClientRect();
      rect = { left: r.left, top: r.top, width: r.width, height: r.height };
    } else if (elOrRect && typeof elOrRect === 'object') {
      rect = elOrRect;
    } else {
      return null;
    }
    ensureHighlightStyle();
    const div = document.createElement('div');
    const pad = 4;
    div.style.cssText = [
      'position:fixed',
      `left:${(rect.left || 0) - pad}px`,
      `top:${(rect.top || 0) - pad}px`,
      `width:${(rect.width || 0) + pad * 2}px`,
      `height:${(rect.height || 0) + pad * 2}px`,
      `border:3px solid ${type === 'input' ? '#22c55e' : '#ef4444'}`,
      'border-radius:4px',
      'pointer-events:none',
      'z-index:2147483647',
      `animation:__bmcp-highlight-fade ${HIGHLIGHT_MS}ms ease-out forwards`,
    ].join(';');
    (document.body || document.documentElement).appendChild(div);
    setTimeout(() => div.remove(), HIGHLIGHT_MS);
    return rect;
  }

  // ── 对外接口 ────────────────────────────────────────────────────────────────

  function start(handler) {
    if (typeof handler !== 'function') throw new Error('recorder.start requires an event handler function');
    flushPendingInput();
    onEvent = handler;
    isRecording = true;
    return true;
  }

  function stop() {
    // 停止前把 debounce 中的最后一笔输入发出，避免丢步骤
    flushPendingInput();
    isRecording = false;
    endComposing();
    onEvent = null;
    return true;
  }

  const listeners = [['click', handleEvent], ['input', handleEvent],
    ['keydown', handleEvent], ['change', handleEvent], ['submit', handleEvent],
    ['compositionstart', handleComposition], ['compositionend', handleComposition]];
  for (const [type, fn] of listeners) {
    document.addEventListener(type, fn, true);
  }

  globalThis.__recorder = {
    start,
    stop,
    get isRecording() { return isRecording; },
    injectHighlight,
  };
})();

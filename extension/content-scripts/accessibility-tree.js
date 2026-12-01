// content-scripts/accessibility-tree.js
// Exposes globalThis.__accessibilityTree

(function () {
  if (globalThis.__accessibilityTree) return; // already injected

  const refMap = new Map();   // ref -> element
  const elemMap = new WeakMap(); // element -> ref
  let refCounter = 0;
  // S18：上一轮快照出现过的 ref 集合，用于标记本轮新出现的元素（* 前缀）。
  // null 表示还没有基准快照（首轮不标任何元素）。
  let lastSnapshotRefs = null;

  function assignRef(el) {
    if (elemMap.has(el)) return elemMap.get(el);
    const ref = `ref_${++refCounter}`;
    // 用 WeakRef 包裹，避免强引用阻止 DOM 元素被 GC（SPA 频繁更新 DOM 场景）
    refMap.set(ref, new WeakRef(el));
    elemMap.set(el, ref);
    return ref;
  }

  const INTERACTIVE = new Set(['a','button','input','select','textarea','details','summary']);
  const INTERACTIVE_ROLES = new Set(['button','link','checkbox','radio','tab','menuitem',
    'menuitemcheckbox','menuitemradio','switch','textbox','searchbox','combobox','option',
    'slider','spinbutton','treeitem']);
  const SKIP_TAGS = new Set(['script','style','noscript','head','meta','link','br','hr','template']);
  // 自身文本已由 innerText 完整表达，子孙中只保留可交互元素，避免文本逐层重复
  const ABSORB_TAGS = new Set(['a','button','h1','h2','h3','h4','h5','h6','label','summary','option','legend']);
  // 无文本也值得输出的结构节点，保留页面骨架
  const STRUCTURAL = new Set(['nav','main','header','footer','form','dialog','table','ul','ol']);
  const MAX_DOM_DEPTH = 300;

  const ROLE_BY_TAG = { a:'link', button:'button', input:'textbox', select:'combobox',
    textarea:'textbox', img:'img', h1:'heading', h2:'heading', h3:'heading',
    h4:'heading', h5:'heading', h6:'heading', ul:'list', ol:'list', li:'listitem',
    table:'table', nav:'navigation', main:'main', header:'banner', footer:'contentinfo',
    form:'form', dialog:'dialog' };

  function getRole(el, tag) {
    const ar = el.getAttribute('aria-role') || el.getAttribute('role');
    if (ar) return ar;
    if (tag === 'input') {
      const t = el.type?.toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
    }
    return ROLE_BY_TAG[tag] || tag;
  }

  function isInteractive(el, tag) {
    if (INTERACTIVE.has(tag) || el.getAttribute('tabindex') != null || el.onclick != null) return true;
    if (el.isContentEditable && el.getAttribute('contenteditable') != null) return true;
    const role = el.getAttribute('role');
    return role != null && INTERACTIVE_ROLES.has(role);
  }

  // 文本工具来自 text-utils.js（注入顺序保证它先于本脚本执行）。万一缺失，退回仅折叠
  // 空白的降级实现，保证 read_page 不因依赖缺失而整体不可用（只是不做零宽剔除/码点保护）。
  const T = globalThis.__textUtils || {
    normText: (s) => (s || '').replace(/\s+/g, ' ').trim(),
    safeSlice: (s, n) => String(s || '').slice(0, n),
    clipText: (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n),
  };
  // 归一（折叠空白 + 剔零宽/PUA + well-formed）后按码点安全截断
  const clip = (s, max) => T.clipText(s, max);
  // read_page 的输出是「一行一元素」的行式格式，下游 prefixTreeRefs（行首正则）、
  // mergeFrameTrees（行边界截断计数）与模型解析都以此为前提：属性值/文本里的换行会把
  // 一行撕成多行，未转义的双引号会提前闭合 value="..." / "text" 字段。clip 已折叠
  // 换行，这里只需转义引号——所有进入引号字段的内容统一在构造行时过这一道。
  const esc = (s) => String(s ?? '').replace(/"/g, '&quot;');

  function getLabel(el) {
    const label = el.getAttribute('aria-label') || el.getAttribute('title') ||
      el.getAttribute('placeholder') || el.getAttribute('alt');
    return label ? clip(label, 120) : '';
  }

  function getOwnText(el) {
    let s = '';
    for (const n of el.childNodes) if (n.nodeType === 3) s += n.nodeValue + ' ';
    return clip(s, 120);
  }

  // 子树里是否还有可交互元素。有则绝不能内联文本，否则那些可操作目标会从树里消失。
  // 返回三态而非布尔（I1 修复）：
  //   'none'     — 没有可交互后代：可上提文本，也可吸收整棵子树
  //   'deep'     — 探查深度超限（>6 层）：确定没有可交互后代在浅层，但深处没探完。
  //                保守起见**只上提文本、不吸收子树**——名字不丢（这是评审实证的"6 层
  //                以上丢名"的来源：旧版连上提也一起禁了），但子元素照常单独输出以防漏交互目标
  //   'found'    — 有可交互后代：既不上提也不吸收（目标必须留在树里）
  function interactiveDescendant(el, depth = 0) {
    if (depth > 6) return 'deep';
    for (const child of el.children) {
      const t = child.tagName.toLowerCase();
      if (SKIP_TAGS.has(t)) continue;
      if (isInteractive(child, t)) return 'found';
      const r = interactiveDescendant(child, depth + 1);
      if (r === 'found') return 'found';
      if (r === 'deep') return 'deep';
    }
    return 'none';
  }
  // 向后兼容的布尔包装（其他调用方仍按真值判断"是否有可交互后代"）
  function hasInteractiveDescendant(el) {
    return interactiveDescendant(el) !== 'none';
  }

  // ── 复合控件的值域内联（S17）──────────────────────────────────────────────────
  // 把「要填什么才算对」直接写进元素行，省掉一次试错调用（参考 browser-use 的
  // slider min/max/current 与 select 前 N 个 option 内联）。只输出紧凑摘要：
  //   select → options=12 [北京, 上海, 广州, …]
  //   range/number → min=0 max=100 step=5 value=20
  // 文本输入框不输出这些（对它们无意义），避免每行都变长。
  const SELECT_PREVIEW = 4;
  function valueDomain(el, tag) {
    if (tag === 'select') {
      const opts = Array.from(el.options || []);
      if (!opts.length) return '';
      const preview = opts.slice(0, SELECT_PREVIEW)
        .map((o) => clip(o.text || o.value, 24))
        .filter(Boolean)
        .join(', ');
      const more = opts.length > SELECT_PREVIEW ? ', …' : '';
      return ` options=${opts.length} [${preview}${more}]`;
    }
    const type = (el.type || '').toLowerCase();
    if (tag === 'input' && (type === 'range' || type === 'number')) {
      const parts = [];
      if (el.min !== '' && el.min != null) parts.push(`min=${el.min}`);
      if (el.max !== '' && el.max != null) parts.push(`max=${el.max}`);
      if (el.step !== '' && el.step != null && el.step !== '1') parts.push(`step=${el.step}`);
      return parts.length ? ` ${parts.join(' ')}` : '';
    }
    return '';
  }

  function walk(el, level, domDepth, ctx, absorbed) {
    if (ctx.full || !el || el.nodeType !== 1 || domDepth > MAX_DOM_DEPTH) return;
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return;

    // display:none / 完全透明的整棵子树不可见，直接剪枝
    const style = getComputedStyle(el);
    if (style.display === 'none' || Number(style.opacity) === 0) return;

    const interactive = isInteractive(el, tag);
    let line = null;
    // 本行实际输出的文本（Rule 5 需要在 if 块外与子元素文本比较，故在函数作用域声明）
    let rawText = '';
    // 本节点是否吸收了整棵子树（Rule 3/6）；同样要在块外供 Rule 5 判断
    let absorbSubtree = absorbed;

    if (style.visibility !== 'hidden') {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const explicitRole = el.getAttribute('role') || el.getAttribute('aria-role');
        const label = getLabel(el);
        let own = absorbed ? '' : getOwnText(el);
        // ── 快照降噪（移植 playwright Distiller 的三条无损规则）──────────────────
        // 典型来源：<div role="button"><span>提交</span></div>——容器自身无文本，
        // 文本藏在唯一子元素里；旧实现输出「button」空行 + 子行「span "提交"」两行，
        // 既费 token 又让模型看到两个候选。规则作用后合并成一行，ref 仍指向容器。
        //
        // 前提：子树内没有可交互元素。有的话绝不能上提/吸收，否则孙辈的可操作目标
        // 会从树里消失（interactiveDescendant 三态保证）。
        if (!label && !own && (explicitRole || INTERACTIVE_ROLES.has(getRole(el, tag)))
            && el.children.length > 0) {
          const desc = interactiveDescendant(el);
          if (desc !== 'found') {
            // 'none' 与 'deep' 都上提文本（名字不丢——这是 I1 修复的关键）；
            // 但只有 'none'（确定无交互后代）才吸收子树，'deep'（深处没探完）保守保留子元素输出
            own = clip(el.innerText, 120);
            if (desc === 'none') absorbSubtree = true;
          }
        }
        const wanted = ctx.filter === 'interactive'
          ? interactive
          : interactive || (!absorbed && (explicitRole || STRUCTURAL.has(tag) || label || own));
        if (wanted) {
          // 文本三选一：显式 label > ABSORB 标签的 innerText > 自身文本子节点。
          // own 只取直接文本子节点（ABSORB 设计前提：父节点文本已由 innerText 表达，
          // 子孙不再重复），不能换成 textContent 全子树文本。三者都已 clip（归一+码点截断）。
          rawText = label || (ABSORB_TAGS.has(tag) ? clip(el.innerText, 120) : own);
          const checked = (el.type === 'checkbox' || el.type === 'radio') ? ` checked=${el.checked}` : '';
          // 密码与秘密字段（type=text 的验证码/票据/PIN 等）只报告"有值"，绝不输出
          // 明文：用户在页面手输密码后调 read_page，旧实现会把密码原文进模型上下文与
          // 会话日志（recorder 侧早已 REDACTED，同一产品内隐私口径必须一致）。
          let value = '';
          if ((tag === 'input' || tag === 'textarea') && el.value) {
            const secret = T.isSecretField ? T.isSecretField(el) : el.type === 'password';
            value = secret ? ' value="••••"' : ` value="${esc(clip(el.value, 60))}"`;
          }
          const disabled = el.disabled ? ' disabled' : '';
          // 值域内联（S17）：select 的选项数/前几项、range/number 的 min/max/step
          const domain = valueDomain(el, tag);
          // 引号字段统一在构造行时转义一次，避免 rawText 里含 " 提前闭合
          // S18：本轮新出现的元素加 * 前缀。只有存在上一轮基准时才标（首轮全是"新"没意义），
// 但**首轮也要记录基准**——否则第二轮的空基准会把所有老元素误标为新。
          const ref = assignRef(el);
          let marker = '';
          if (ctx.previousRefs && !ctx.previousRefs.has(ref)) {
            marker = '* ';
            ctx.newRefCount = (ctx.newRefCount || 0) + 1;
          }
          ctx.currentRefs.add(ref);
          line = `${marker}[${ref}] ${getRole(el, tag)}${disabled}${checked}${value}${domain}${rawText ? ` "${esc(rawText)}"` : ''}`;
        }
        if (absorbSubtree) absorbed = true;
      }
    }

    let childLevel = level;
    if (line !== null) {
      if (level > ctx.maxLevel) return;
      ctx.lines.push('  '.repeat(level) + line);
      ctx.chars += line.length + level * 2 + 1;
      if (ctx.chars > ctx.maxChars) { ctx.full = true; return; }
      childLevel = level + 1;
      // Rule 5（removeNameRepeatingChild）：唯一子元素的文本与父节点已输出的名字
      // 完全相同时，子元素是纯冗余（<div role="group" "库存状态"><span>库存状态</span>）。
      // 此时代替它输出：名字已经表达过，再打一行只是重复。
      const kids = renderedChildren(el, tag);
      if (kids.length === 1 && rawText && !absorbSubtree) {
        const only = kids[0];
        const onlyTag = only.tagName.toLowerCase();
        if (!SKIP_TAGS.has(onlyTag) && !isInteractive(only, onlyTag)
            && !hasInteractiveDescendant(only)
            && clip(only.innerText, 120) === rawText) {
          // 子元素自身还是要分配 ref（find→click 可能命中它），但不单独成行
          assignRef(only);
          return;
        }
      }
    }

    const childAbsorbed = absorbed || ABSORB_TAGS.has(tag);
    for (const child of renderedChildren(el, tag)) walk(child, childLevel, domDepth + 1, ctx, childAbsorbed);
  }

  // 按渲染后的结构取子节点：open shadow root 取其子元素，slot 取分配到它的元素（无分配则用 fallback 子节点）
  function renderedChildren(el, tag) {
    if (tag === 'slot') {
      const assigned = el.assignedElements({ flatten: true });
      return assigned.length ? assigned : el.children;
    }
    return el.shadowRoot ? el.shadowRoot.children : el.children;
  }

  globalThis.__accessibilityTree = {
    generate(filter = 'all', maxDepth = 15, maxChars = 50000, refId = null) {
      const root = refId ? this.getElementByRef(refId) : document.body;
      if (refId && !root) return { tree: `[Error] Element not found: ${refId}`, elementCount: 0 };
      // S18：与上一轮快照对比，标记本轮新出现的元素（* 前缀）。模型据此看出
      // "我刚点完之后页面多出了什么"（弹层、Toast、动态列表项），比反复整页重读省得多。
      // 参考 browser-use 的「新出现元素加 *」。只在与上一轮有交集时标记，首轮不标。
      const ctx = {
        filter, maxLevel: maxDepth, maxChars, lines: [], chars: 0, full: false,
        previousRefs: lastSnapshotRefs, currentRefs: new Set(),
      };
      walk(root || document.body, 0, 0, ctx, false);
      let tree = ctx.lines.join('\n');
      let elementCount = ctx.lines.length;
      // 二次防御性截断：ctx.chars 的行内计数与实际 join 长度可能有细微出入，
      // 万一仍超预算就在行边界切掉尾部。截断后 elementCount 必须同步为实际行数，
      // 否则下游按 elementCount 判断"输出了几个元素"会多算被切掉的行。
      if (tree.length > maxChars) {
        const cut = tree.lastIndexOf('\n', maxChars);
        tree = cut > 0 ? tree.slice(0, cut) : ''; // 无换行的单行超长 → 直接清空并标记截断
        elementCount = tree ? tree.split('\n').length : 0;
        ctx.full = true;
      }
      // 本轮快照成为下一轮的对比基准
      lastSnapshotRefs = ctx.currentRefs;
      const newCount = ctx.newRefCount || 0;
      return { tree, elementCount, truncated: ctx.full, newElements: newCount };
    },

    getElementByRef(ref) {
      const wr = refMap.get(ref);
      if (!wr) return null;
      const el = wr.deref();
      // 元素已被 GC 回收，清理死引用
      if (!el) { refMap.delete(ref); return null; }
      // 元素仍在内存但已脱离文档（SPA 组件卸载、导航后旧树残留）：对自动化无意义，
      // 顺手清理以免 refMap 长期积累无效项
      if (el.isConnected === false) { refMap.delete(ref); elemMap.delete(el); return null; }
      return el;
    },

    /**
     * 解释一个 ref 为什么失效（S1）。调用方据此给出可操作的错误文案，
     * 而不是笼统的 "Element not found"——模型需要知道该重读快照还是重试。
     * 参考 nanobrowser 的「失效带原因」（document/frame-detached/debugger-detached）。
     * 返回 null 表示 ref 当前有效。
     */
    explainRefFailure(ref) {
      const wr = refMap.get(ref);
      if (!wr) return 'never-assigned';   // ref 格式对但本会话从未分配过（多为上层缓存陈旧）
      const el = wr.deref();
      if (!el) return 'gc-collected';      // 元素已被回收
      if (el.isConnected === false) return 'detached'; // 元素已脱离文档（导航/组件卸载）
      return null;
    },

    getElementCoordinates(ref, { scrollIntoView = false } = {}) {
      const el = this.getElementByRef(ref);
      if (!el) return null;
      if (scrollIntoView) el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    },

    // 为指定元素分配或返回已有的 ref 字符串，供 page-bridge 等外部模块使用
    getOrAssignRef(el) {
      return assignRef(el);
    },
  };
})();

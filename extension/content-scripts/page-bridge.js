// content-scripts/page-bridge.js
// Exposes globalThis.__pageBridge

(function () {
  if (globalThis.__pageBridge) return;

  // 搜索结果 text 的截断上限，必须与 recorder.js 的 TARGET_TEXT_CAP 一致：
  // 回放时 background.js 用录制存的 target.text 与此处返回的 it.text 做全等比较，
  // 两侧截断长度不同会让长 label 的定位失败。改这里要同步改 recorder.js。
  const SEARCH_TEXT_CAP = 100;

  // 文本工具来自 text-utils.js（注入顺序保证它先于本脚本）。缺失时退回仅折叠空白的
  // 降级实现：get_page_text / find 仍可用，只是不做零宽剔除与码点保护。
  const T = globalThis.__textUtils || {
    normText: (s) => (s || '').replace(/\s+/g, ' ').trim(),
    safeSlice: (s, n) => String(s || '').slice(0, n),
    clipText: (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n),
  };

  /**
   * 提取正文。startFrom 为续读游标（上次返回的 next_start_char），maxChars 为本次窗口大小。
   * 返回 { url, title, sourceElement, content, totalChars, next_start_char }：
   * next_start_char 有值表示后面还有内容，模型据此续读而不是靠加大 max_chars 一次吃下
   * （逐段读对长中文文章更省 token，也让截断位置可见）。旧实现只在末尾塞一句
   * "truncated — increase max_chars"，模型不知道从哪继续。
   */
  function getPageText(maxChars = 50000, startFrom = 0) {
    const url = location.href;
    const title = document.title;
    // 保留段落换行的归一：中文正文的分段全靠 \n，折叠成空格会变一整坨单行
    const keepLines = T.normTextKeepLines || T.normText;

    // Try article/main content first
    const candidates = ['article', 'main', '[role="main"]', '.article-body',
      '.post-content', '.entry-content', '#content', '#main'];
    let sourceEl = 'body';
    let content = '';

    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el) {
        const text = keepLines(el.innerText || el.textContent || '');
        if (text.length > 200) { content = text; sourceEl = sel; break; }
      }
    }

    if (!content) {
      content = keepLines(document.body?.innerText || document.body?.textContent || '');
    }

    const totalChars = content.length;
    const start = Math.max(0, Math.min(Number(startFrom) || 0, totalChars));
    const end = start + Math.max(1, Number(maxChars) || 50000);
    // 码点安全截断：窗口末尾落在 emoji/CJK 扩展 B 代理对中间时回退一位，
    // 不留半个字符（旧 slice(0, maxChars) 会切出 U+FFFD 污染输出）
    const window = T.safeSlice(content.slice(start), end - start);
    const nextStart = start + window.length;
    return {
      url, title, sourceElement: sourceEl,
      content: window,
      totalChars,
      // 只在确实还有剩余时给游标；等于 totalChars 表示已读完
      next_start_char: nextStart < totalChars ? nextStart : null,
    };
  }

  function searchElements(query, maxResults = 20) {
    if (!query) return [];
    // ref 必须由 accessibility-tree 分配：parseRef 只认 ref_N / f<N>.ref_N 形态，
    // 旧实现在 tree 缺失时兜底造 `search_N`，find 会把它返回给模型，随后 click 该 ref
    // 必然报 Element not found 且毫无提示。tree 与 page-bridge 同批注入，缺失说明注入
    // 已损坏——返回空数组（find 会回 "No elements found"），比返回不可点击的假 ref 诚实。
    // 注意契约是「返回数组」：searchAllFrames/mergeFindResults 按数组消费，不能返回对象。
    if (!globalThis.__accessibilityTree) return [];
    // find 的文本匹配：查询词与页面文本都必须过同一套归一（剔零宽字符/PUA、折叠空白、
    // toLowerCase），否则公众号、防复制站点在字间插的零宽字符会让 includes 匹配失败——
    // 模型看到的可视文本是「立即购买」，页面里实际是「立\u200B即\u200B购\u200B买」，
    // 归一前搜不到，归一后命中。这是中文场景 find 假阴性的主要来源。
    const norm = (s) => T.normText(s).toLowerCase();
    const terms = norm(query).split(/\s+/).filter(Boolean);

    function score(el) {
      const texts = [
        el.innerText, el.textContent, el.getAttribute('aria-label'),
        el.getAttribute('title'), el.getAttribute('placeholder'),
        el.getAttribute('alt'), el.getAttribute('value'),
      ].map(norm);
      const combined = texts.join(' ');
      let s = 0;
      for (const term of terms) {
        if (combined.includes(term)) s += 10;
        if (texts[0]?.includes(term)) s += 5; // innerText bonus
      }
      return s;
    }

    function isVisible(el) {
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }

    const results = [];
    // 交互控件优先，普通可见文本也纳入：span.link-text、pre 结果区常用于
    // 自定义按钮和 waitText，不能只扫描 button/input 导致结果存在却等不到。
    const SELECTOR = 'a, button, input, select, textarea, label, [role], [tabindex], span, pre, p, td, th, li';
    const MAX_SHADOW_DEPTH = 20;
    const allEls = [];
    (function collect(root, depth) {
      allEls.push(...root.querySelectorAll(SELECTOR));
      if (depth >= MAX_SHADOW_DEPTH) return;
      for (const host of root.querySelectorAll('*')) {
        if (host.shadowRoot) collect(host.shadowRoot, depth + 1);
      }
    })(document, 0);

    // tree 在函数顶部已确保存在（否则早返回空数组）
    const tree = globalThis.__accessibilityTree;
    for (const el of allEls) {
      if (!isVisible(el)) continue;
      const s = score(el);
      if (s > 0) {
        // 用 accessibility-tree 的 getOrAssignRef 获取稳定 ref，确保 find→click 链路互通
        results.push({
          ref: tree.getOrAssignRef(el),
          role: el.getAttribute('role') || el.tagName.toLowerCase(),
          text: T.clipText(el.innerText || el.textContent || el.getAttribute('aria-label') || '', SEARCH_TEXT_CAP),
          score: s,
          element: el,
        });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, maxResults).map(({ element: _el, ...rest }) => rest);
  }

  globalThis.__pageBridge = { getPageText, searchElements };
})();

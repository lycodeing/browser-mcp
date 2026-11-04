// content-scripts/page-bridge.js
// Exposes globalThis.__pageBridge

(function () {
  if (globalThis.__pageBridge) return;

  // 搜索结果 text 的截断上限，必须与 recorder.js 的 TARGET_TEXT_CAP 一致：
  // 回放时 background.js 用录制存的 target.text 与此处返回的 it.text 做全等比较，
  // 两侧截断长度不同会让长 label 的定位失败。改这里要同步改 recorder.js。
  const SEARCH_TEXT_CAP = 100;

  function getPageText(maxChars = 50000) {
    const url = location.href;
    const title = document.title;

    // Try article/main content first
    const candidates = ['article', 'main', '[role="main"]', '.article-body',
      '.post-content', '.entry-content', '#content', '#main'];
    let sourceEl = 'body';
    let content = '';

    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el) {
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (text.length > 200) { content = text; sourceEl = sel; break; }
      }
    }

    if (!content) {
      content = (document.body?.innerText || document.body?.textContent || '').replace(/\s+/g, ' ').trim();
    }

    if (content.length > maxChars) content = content.slice(0, maxChars);
    return { url, title, sourceElement: sourceEl, content };
  }

  function searchElements(query, maxResults = 20) {
    if (!query) return [];
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);

    function score(el) {
      const texts = [
        el.innerText, el.textContent, el.getAttribute('aria-label'),
        el.getAttribute('title'), el.getAttribute('placeholder'),
        el.getAttribute('alt'), el.getAttribute('value'),
      ].map(t => (t || '').toLowerCase());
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
    // 精准选择器直接命中可交互元素，避免全量 DOM 扫描；递归进入 open shadow root
    const SELECTOR = 'a, button, input, select, textarea, label, [role], [tabindex]';
    const MAX_SHADOW_DEPTH = 20;
    const allEls = [];
    (function collect(root, depth) {
      allEls.push(...root.querySelectorAll(SELECTOR));
      if (depth >= MAX_SHADOW_DEPTH) return;
      for (const host of root.querySelectorAll('*')) {
        if (host.shadowRoot) collect(host.shadowRoot, depth + 1);
      }
    })(document, 0);

    for (const el of allEls) {
      if (!isVisible(el)) continue;
      const s = score(el);
      if (s > 0) {
        // 使用 accessibility-tree 的 getOrAssignRef 获取稳定 ref，确保 find→click 链路互通
        const tree = globalThis.__accessibilityTree;
        const ref = tree ? tree.getOrAssignRef(el) : `search_${results.length + 1}`;

        results.push({
          ref,
          role: el.getAttribute('role') || el.tagName.toLowerCase(),
          text: ((el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g,' ').trim()).slice(0, SEARCH_TEXT_CAP),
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

// 页面侧调研快捷操作：按可见文本定位并输出可点击 ref、可见表单摘要。
// 与 page-bridge 同批注入，ref 继续由 accessibility-tree 统一分配。
(function () {
  if (globalThis.__researchTools) return;
  const T = globalThis.__textUtils;
  const norm = value => T ? T.normText(String(value ?? '')) : String(value ?? '').replace(/\s+/g, ' ').trim();

  function visible(el) {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden'
      && Number(style.opacity) !== 0 && (el.tagName.toLowerCase() === 'option' || (rect.width > 0 && rect.height > 0));
  }

  function allElements(root = document) {
    const result = [];
    const visit = node => {
      for (const el of node.querySelectorAll('*')) {
        result.push(el);
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root);
    return result.filter(visible);
  }

  function ownText(el) {
    return norm(Array.from(el.childNodes || []).filter(n => n.nodeType === 3).map(n => n.nodeValue).join(' '));
  }

  function interactive(el) {
    const tag = el.tagName.toLowerCase();
    return ['a', 'button', 'input', 'select', 'textarea', 'label'].includes(tag)
      || el.getAttribute('role') || el.getAttribute('tabindex') != null || el.onclick != null;
  }

  function findTextTarget({ text, withinText = '', exact = true, scope = 'page' }) {
    if (!norm(text)) return { error: 'text required' };
    const wanted = norm(text);
    let candidates = allElements().filter(el => {
      const tag = el.tagName.toLowerCase();
      // body/html 的文本等于整页文本，点击其中心是误点，永不作为候选。
      if (tag === 'body' || tag === 'html') return false;
      const label = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || '');
      return exact ? ownText(el) === wanted || label === wanted : label.includes(wanted);
    });
    if (scope === 'visible-dialog') {
      candidates = candidates.filter(el => el.closest('dialog,[role="dialog"],[aria-modal="true"],.ti3-dialog,.ti3-drawer'));
    }
    if (withinText) {
      const scopeText = norm(withinText);
      // 沿祖先链（含 shadow host 跳转）找首个包含作用域文本的容器；
      // 只看直接父级会在深层嵌套（span>i>b）或 Shadow DOM 边界处失效。
      // 取首个包含作用域文本、且不同时包含其他行候选的祖先作为作用域容器：
      // jsdom 无布局时 innerText 退化为 textContent，section 会含两行文本，
      // 必须跳过这类共同外层，落到各自的行容器（p/div.row）。
      const scopeContainer = el => {
        let node = el.parentElement || (el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null);
        for (let depth = 0; node && depth < 12; depth++) {
          const tag = node.tagName ? node.tagName.toLowerCase() : '';
          if (tag === 'body' || tag === 'html') return null;
          const text = norm(node.innerText || node.textContent);
          const holdsOther = candidates.some(other => other !== el && !el.contains(other) && !other.contains(el) && node.contains(other));
          if (text.includes(scopeText) && !holdsOther) return node;
          node = node.parentElement || (node.getRootNode() instanceof ShadowRoot ? node.getRootNode().host : null);
        }
        return null;
      };
      const scoped = candidates.map(el => ({ el, container: scopeContainer(el) })).filter(x => x.container);
      candidates = scoped.filter(({ el, container }) =>
        !scoped.some(other => other.el !== el && other.container === container && el.contains(other.el))).map(x => x.el);
    }
    const actionable = candidates.filter(el => interactive(el) || !el.children.length);
    const choices = (actionable.length ? actionable : candidates).map(el => ({
      ref: globalThis.__accessibilityTree.getOrAssignRef(el), tag: el.tagName.toLowerCase(),
      text: norm(el.innerText || el.textContent).slice(0, 120),
    }));
    return { matches: choices };
  }

  // 秘密字段判定统一走 text-utils.js 的 isSecretField（与 SECRET_KEY 同口径，
  // read_page/recorder/inspect_form 共用）；缺失时退回 password-only 降级。
  function secretField(el) {
    return T && T.isSecretField ? T.isSecretField(el) : el.type === 'password';
  }

  function inspectForm({ scope = 'visible-dialog', includeValues = false, maxFields = 50 } = {}) {
    const dialogSelector = 'dialog,[role="dialog"],[aria-modal="true"],.ti3-dialog,.ti3-drawer';
    let roots = scope === 'visible-dialog'
      ? allElements().filter(el => el.matches(dialogSelector)) : [document.body];
    roots = roots.filter(root => !roots.some(other => other !== root && other.contains(root)));
    if (!roots.length) return { scope, title: '', fields: [], message: 'No visible dialog; use scope:"page" to inspect the page' };
    const title = roots.map(root => norm(root.querySelector('h1,h2,h3,[role="heading"],.ti3-dialog-header,.ti3-drawer-header')?.textContent)).filter(Boolean).join(' | ');
    const fields = [];
    let truncated = false;
    for (const root of roots) {
      for (const el of root.querySelectorAll('input,select,textarea,button,a,[role],[tabindex],[class*="switch"]')) {
        if (!visible(el)) continue;
        if (fields.length >= maxFields) { truncated = true; break; }
        const tag = el.tagName.toLowerCase();
        const type = el.type || el.getAttribute('role') || tag;
        const field = {
          ref: globalThis.__accessibilityTree.getOrAssignRef(el), tag, type,
          name: el.name || '', label: norm(el.getAttribute('aria-label') || el.placeholder || el.innerText).slice(0, 120),
        };
        if (tag === 'select') {
          field.value = el.value;
          field.options = Array.from(el.options).map(option => ({ text: norm(option.text), value: option.value, selected: option.selected }));
        } else if (type === 'checkbox' || type === 'radio') field.checked = el.checked;
        else if (el.matches('[class*="switch"]')) field.on = !/(^|[-_])off([-_]|$)/i.test(el.className) && el.getAttribute('aria-checked') !== 'false';
        else if (tag === 'input' || tag === 'textarea') {
          if (includeValues && type !== 'password' && !secretField(el)) field.value = el.value;
          else if (el.value) field.hasValue = true;
          field.required = el.required;
        }
        fields.push(field);
      }
    }
    return { scope, title, fields, truncated };
  }

  globalThis.__researchTools = { findTextTarget, inspectForm };
})();

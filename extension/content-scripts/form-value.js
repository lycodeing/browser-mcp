// content-scripts/form-value.js
// Exposes globalThis.__formValue
//
// form_input / form_input_multi 的页面侧写入逻辑。抽成独立 content script 而非内嵌在
// background.js 的 executeScript 函数字面量里，原因有二：
//   1) executeScript 的 func 必须自包含，内嵌写法无法被 node --test 覆盖——而这里的
//      框架兼容时序（React 原生 setter、checkbox 走 click）恰是最容易出错的部分；
//   2) 单个与批量设置共享同一实现，集中在一处便于维护。
// background.js 通过 runInRefFrame 调用 globalThis.__formValue.set(ref, value)。

(function () {
  if (globalThis.__formValue) return;

  // React 等框架给 input/textarea 的 value 装了自有 tracker，直接 el.value = x 会被
  // 框架判定为"值未变"而不触发 onChange。取原型上的原生 setter 赋值可绕过 tracker，
  // 再派发 InputEvent('input') 让受控组件感知——这是社区验证过的标准手法。
  function setNative(el, val) {
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc?.set) desc.set.call(el, val); else el.value = val;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: val }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // checkbox/radio 必须走 click 而不是只派发 change：React 的 ChangeEventPlugin 把
  // 这两类的 onChange 映射自原生 click 事件（跨浏览器一致性考虑），只 dispatch change
  // 时 DOM 的 checked 变了但 React state 没变，表单提交会拿到旧状态且无任何报错。
  // el.click() 同时触发 click 与 change，对原生页面与 Vue（v-model 听 change）同样有效。
  function setChecked(el, value) {
    const want = value === true || value === 'true' || value === 'checked'
      || value === 1 || value === '1';
    const radio = el.type.toLowerCase() === 'radio';
    if (el.checked === want && !radio) return; // 已是目标状态，重复 click 会把它改回去
    el.click();
    // click 被页面 preventDefault 拦下时兜底：直接置位并补发 change
    if (el.checked !== want) {
      el.checked = want;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function setSelect(el, value) {
    const want = String(value);
    for (const o of el.options) {
      if (o.value === want || o.text === want) {
        el.value = o.value;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { success: true };
      }
    }
    return { success: false, error: 'Option not found' };
  }

  /**
   * 在 ref 指向的表单控件上写入值。
   * 返回 { success:true, fieldName } 或 { success:false, error }；
   * error 为 'not-found' 时调用方应换成带候选提示的 ref 失效文案。
   */
  function set(ref, value) {
    const tree = globalThis.__accessibilityTree;
    if (!tree) return { success: false, error: 'Accessibility tree not available' };
    const el = tree.getElementByRef(ref);
    if (!el) return { success: false, error: 'not-found' };

    const tag = el.tagName.toLowerCase();
    const editable = el.isContentEditable === true;
    if (!['input', 'select', 'textarea'].includes(tag) && !editable) {
      return { success: false, error: `${el.tagName} is not a form control` };
    }

    if (tag === 'select') {
      const res = setSelect(el, value);
      if (!res.success) return res;
    } else if (tag === 'input') {
      const t = (el.type || '').toLowerCase();
      if (t === 'checkbox' || t === 'radio') setChecked(el, value);
      else if (t === 'file') return { success: false, error: 'Use file_upload tool' };
      else setNative(el, String(value));
    } else if (tag === 'textarea') {
      setNative(el, String(value));
    } else {
      // contenteditable：走真实编辑命令，React/Vue 的内容编辑器兼容性最好
      el.focus();
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, String(value));
    }
    return { success: true, fieldName: el.name || el.id || ref };
  }

  globalThis.__formValue = { set };
})();

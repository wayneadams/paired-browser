// This function is self-contained because scripting.executeScript serializes it.
export function domOperation(operation, args) {
  const fail = (code, message) => ({ __error: { code, message } });
  const selector = args.selector || args.target;
  const find = () => {
    if (typeof selector !== 'string' || !selector) throw new Error('A CSS selector is required.');
    const elements = document.querySelectorAll(selector);
    if (elements.length !== 1) throw new Error(`Selector must match exactly one element (matched ${elements.length}).`);
    return elements[0];
  };
  try {
    if (Number.isFinite(args.deadline) && Date.now() >= args.deadline && operation !== 'snapshot') return fail('OPERATION_TIMEOUT', 'Command deadline expired before DOM input.');
    if (operation === 'snapshot') {
      const nodes = [];
      const candidates = document.querySelectorAll('h1,h2,h3,h4,h5,h6,a,button,input,textarea,select,[role],[aria-label],summary');
      for (const element of candidates) {
        if (nodes.length >= 2000) break;
        if (!element.getClientRects().length || getComputedStyle(element).visibility === 'hidden') continue;
        const path = [];
        let node = element;
        while (node && node.nodeType === 1) {
          if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
            path.unshift(`#${CSS.escape(node.id)}`); break;
          }
          const siblings = node.parentElement ? [...node.parentElement.children].filter(other => other.tagName === node.tagName) : [node];
          path.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(node) + 1})`);
          node = node.parentElement;
        }
        nodes.push({ selector: path.join(' > '), tag: element.tagName.toLowerCase(), role: element.getAttribute('role'),
          name: (element.getAttribute('aria-label') || element.innerText || element.getAttribute('placeholder') || '').slice(0, 1000),
          value: 'value' in element ? element.value : undefined, disabled: !!element.disabled,
          href: element.tagName === 'A' ? element.href : undefined });
      }
      return { title: document.title, url: location.href, text: (document.body?.innerText || '').slice(0, 120000), nodes,
        truncated: candidates.length > 2000, source: 'DOM approximation, not the full accessibility tree' };
    }
    const element = find();
    if (operation === 'click') {
      if (element.disabled) return fail('ELEMENT_DISABLED', 'Element is disabled.');
      element.click();
      return { input: 'synthetic DOM click', trusted: false };
    }
    if (operation === 'fill') {
      const value = String(args.value ?? args.text ?? '');
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        if (element.disabled || element.readOnly || ['file', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'hidden'].includes(element.type)) {
          return fail('INPUT_DENIED', 'Input cannot be filled.');
        }
        // Invoke the prototype setter instead of React's instance value tracker.
        const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
      } else if (element.isContentEditable) element.textContent = value;
      else return fail('INPUT_DENIED', 'Target is not a text input or editable element.');
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return { input: 'synthetic DOM fill', trusted: false };
    }
    if (operation === 'select') {
      if (!(element instanceof HTMLSelectElement) || element.disabled) return fail('INPUT_DENIED', 'Target is not an enabled select.');
      const values = args.values || [args.value];
      if (!Array.isArray(values) || (!element.multiple && values.length !== 1) ||
          values.some(value => ![...element.options].some(option => option.value === value && !option.disabled))) {
        return fail('INVALID_ARGUMENT', 'Requested options are unavailable.');
      }
      for (const option of element.options) option.selected = values.includes(option.value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return { values, input: 'synthetic DOM select', trusted: false };
    }
    return fail('UNKNOWN_OPERATION', 'Unsupported DOM operation.');
  } catch (error) { return fail('DOM_ERROR', error.message); }
}

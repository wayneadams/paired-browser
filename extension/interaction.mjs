// Original implementation using the Chrome DevTools Protocol. Agent360 browser-mcp
// (MIT), extension/background.js, was consulted for key input failure behavior;
// no source was copied. See the coordinator's THIRD_PARTY_NOTICES for upstream context.
import { fault } from './core.mjs';

export const INTERACTION_OPERATIONS = new Set([
  'press_key', 'pointer_click', 'type_text', 'hover', 'double_click', 'right_click', 'scroll', 'drag', 'drop_data'
]);

function number(value, name, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw fault('INVALID_ARGUMENT', `${name} must be finite and between ${min} and ${max}.`);
  }
  return value;
}

function selector(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
    throw fault('INVALID_ARGUMENT', 'A nonempty CSS selector of at most 4096 characters is required.');
  }
  return value;
}

function modifiers(args) {
  for (const name of ['alt', 'ctrl', 'meta', 'shift']) {
    if (args[name] !== undefined && typeof args[name] !== 'boolean') {
      throw fault('INVALID_ARGUMENT', `${name} must be boolean.`);
    }
  }
  return (args.alt ? 1 : 0) | (args.ctrl ? 2 : 0) | (args.meta ? 4 : 0) | (args.shift ? 8 : 0);
}

async function checked(ctx, active = false) {
  const tab = await ctx.checked();
  if (!tab || tab.id !== ctx.tabId || tab.windowId !== ctx.windowId) {
    throw fault('ROUTE_STALE', 'Input target is no longer in the routed window.');
  }
  if (active && !tab.active) throw fault('FOREGROUND_REQUIRED', 'CDP input requires the routed tab to be active; no focus was changed.');
  return tab;
}

async function dom(ctx, func, args, frameId) {
  await checked(ctx);
  const result = await ctx.runDOM(func, args, frameId);
  if (result?.__error) throw fault(result.__error.code, result.__error.message);
  await checked(ctx);
  return result;
}

async function topFrame(ctx, frameId) {
  if (frameId === undefined) return;
  if (typeof frameId !== 'string' || !frameId || frameId.length > 256) {
    throw fault('INVALID_ARGUMENT', 'frameId must be a bounded CDP frame identifier.');
  }
  await checked(ctx);
  const tree = await ctx.cdp('Page.getFrameTree', {});
  if (tree.frameTree?.frame?.id !== frameId) {
    throw fault('UNSUPPORTED_FRAME', 'Coordinate CDP input supports only the current top frame.');
  }
}

// Serialized by runDOM: do not reference module helpers or closed-over state.
function measurePoint(args) {
  try {
    let x = args.x, y = args.y;
    if (args.selector !== undefined) {
      const matches = document.querySelectorAll(args.selector);
      if (matches.length !== 1) return { __error: { code: 'ELEMENT_AMBIGUOUS', message: 'Selector must match exactly one element.' } };
      const element = matches[0];
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (style.visibility !== 'visible' || style.display === 'none' || Number(style.opacity) === 0 || element.disabled) {
        return { __error: { code: 'ELEMENT_NOT_VISIBLE', message: 'Target is hidden or disabled.' } };
      }
      const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
      const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
      if (right <= left || bottom <= top) return { __error: { code: 'ELEMENT_NOT_VISIBLE', message: 'Target has no visible viewport area.' } };
      x = (left + right) / 2; y = (top + bottom) / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || (hit !== element && !element.contains(hit))) {
        return { __error: { code: 'ELEMENT_OBSCURED', message: 'Target is covered at its measured input point.' } };
      }
    }
    return { x, y, width: innerWidth, height: innerHeight };
  } catch (error) {
    return { __error: { code: 'DOM_ERROR', message: error.message } };
  }
}

async function point(ctx, args) {
  if (args.selector !== undefined) {
    selector(args.selector);
    if (args.x !== undefined || args.y !== undefined) throw fault('INVALID_ARGUMENT', 'Use selector or x/y, not both.');
  } else {
    number(args.x, 'x', 0, 100000); number(args.y, 'y', 0, 100000);
  }
  const value = await dom(ctx, measurePoint, [args]);
  number(value.width, 'viewport width', 1, 100000);
  number(value.height, 'viewport height', 1, 100000);
  number(value.x, 'measured x', 0, value.width - Number.EPSILON);
  number(value.y, 'measured y', 0, value.height - Number.EPSILON);
  if (value.x >= value.width || value.y >= value.height) throw fault('ELEMENT_NOT_VISIBLE', 'Input point is outside the viewport.');
  return { x: value.x, y: value.y };
}

async function event(ctx, method, params) {
  await checked(ctx, true);
  return ctx.cdp(method, params);
}

// Release is cleanup, not a replay. Route/active checks also apply to cleanup:
// never send even a release to an inactive or moved tab.
async function pairedEvents(press, body, release) {
  let error;
  try { await press(); await body(); } catch (caught) { error = caught; }
  try { await release(); } catch (caught) {
    if (!error) error = caught;
    else error.cleanupError = { code: caught.code, message: caught.message };
  }
  if (error) throw error;
}

function keyParams(args, mask) {
  const names = {
    Backspace: [8, 'Backspace'], Tab: [9, 'Tab'], Enter: [13, 'Enter'],
    Shift: [16, 'ShiftLeft'], Control: [17, 'ControlLeft'], Alt: [18, 'AltLeft'],
    Escape: [27, 'Escape'], Space: [32, 'Space'], ' ': [32, 'Space'],
    PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'], End: [35, 'End'], Home: [36, 'Home'],
    ArrowLeft: [37, 'ArrowLeft'], ArrowUp: [38, 'ArrowUp'], ArrowRight: [39, 'ArrowRight'], ArrowDown: [40, 'ArrowDown'],
    Insert: [45, 'Insert'], Delete: [46, 'Delete'], Meta: [91, 'MetaLeft']
  };
  if (typeof args.key !== 'string' || !args.key || args.key.length > 32) throw fault('INVALID_ARGUMENT', 'key must be a supported named key or one character.');
  let key = args.key, mapping = names[key];
  if (/^F([1-9]|1[0-2])$/.test(key)) mapping = [111 + Number(key.slice(1)), key];
  if (/^[a-zA-Z]$/.test(key)) mapping = [key.toUpperCase().charCodeAt(0), `Key${key.toUpperCase()}`];
  if (/^[0-9]$/.test(key)) mapping = [key.charCodeAt(0), `Digit${key}`];
  const punctuation = { ';': [186, 'Semicolon'], '=': [187, 'Equal'], ',': [188, 'Comma'], '-': [189, 'Minus'], '.': [190, 'Period'], '/': [191, 'Slash'], '`': [192, 'Backquote'], '[': [219, 'BracketLeft'], '\\': [220, 'Backslash'], ']': [221, 'BracketRight'], "'": [222, 'Quote'] };
  mapping ||= punctuation[key];
  const shifted = { '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', ':': ';', '+': '=', '<': ',', '_': '-', '>': '.', '?': '/', '~': '`', '{': '[', '|': '\\', '}': ']', '"': "'" };
  if (!mapping && shifted[key]) {
    const base = shifted[key];
    mapping = punctuation[base] ?? [base.charCodeAt(0), `Digit${base}`];
  }
  if (!mapping) throw fault('INVALID_ARGUMENT', 'Unsupported key; use a supported named key or ASCII character.');
  if (key === 'Space') key = ' ';
  if ((mask & 8) && /^[a-z]$/.test(key)) key = key.toUpperCase();
  if (args.code !== undefined && (typeof args.code !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(args.code))) {
    throw fault('INVALID_ARGUMENT', 'code must be a bounded keyboard code.');
  }
  return { key, code: args.code ?? mapping[1], windowsVirtualKeyCode: mapping[0], nativeVirtualKeyCode: mapping[0], modifiers: mask };
}

function scrollDOM(args) {
  try {
    let target = document.scrollingElement;
    if (args.selector !== undefined) {
      const matches = document.querySelectorAll(args.selector);
      if (matches.length !== 1) return { __error: { code: 'ELEMENT_AMBIGUOUS', message: 'Selector must match exactly one scroll container.' } };
      target = matches[0];
    }
    if (!target) return { __error: { code: 'DOM_ERROR', message: 'No scroll container.' } };
    if (args.intoView) {
      const before=target.getBoundingClientRect();target.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const after=target.getBoundingClientRect();
      return {input:'DOM',trusted:false,method:'scroll-into-view',before:{x:before.left,y:before.top},after:{x:after.left,y:after.top},visible:after.bottom>0&&after.right>0&&after.top<innerHeight&&after.left<innerWidth};
    }
    const before = { x: target.scrollLeft, y: target.scrollTop };
    target.scrollBy({ left: args.x, top: args.y, behavior: 'instant' });
    const after = { x: target.scrollLeft, y: target.scrollTop };
    return { input: 'DOM', trusted: false, before, after, moved: before.x !== after.x || before.y !== after.y };
  } catch (error) { return { __error: { code: 'DOM_ERROR', message: error.message } }; }
}

function dropDOM(args) {
  try {
    const matches = document.querySelectorAll(args.selector);
    if (matches.length !== 1) return { __error: { code: 'ELEMENT_AMBIGUOUS', message: 'Selector must match exactly one drop target.' } };
    const target = matches[0], dataTransfer = new DataTransfer();
    for (const [type, value] of Object.entries(args.data)) dataTransfer.setData(type, value);
    const rect = target.getBoundingClientRect();
    const options = { bubbles: true, cancelable: true, dataTransfer, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    const accepted = [];
    for (const type of ['dragenter', 'dragover', 'drop']) accepted.push(!target.dispatchEvent(new DragEvent(type, options)));
    return { input: 'DOM', trusted: false, events: ['dragenter', 'dragover', 'drop'], canceled: accepted, landed: null };
  } catch (error) { return { __error: { code: 'DOM_ERROR', message: error.message } }; }
}

function focusText(args) {
  const nodes = document.querySelectorAll(args.selector);
  if (nodes.length !== 1) throw new Error('Text selector must match exactly one element.');
  const el = nodes[0];
  if (el.disabled || el.readOnly || (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement) && !el.isContentEditable) || ['file','checkbox','radio','button','submit','reset','image','hidden','date','number'].includes(el.type)) throw new Error('Target is not an enabled text control.');
  const value = 'value' in el ? el.value : el.textContent;
  if (args.read) return { actual: value };
  el.focus({ preventScroll: true });
  if (args.clear) {
    if (typeof el.select === 'function') el.select();
    else { const range=document.createRange();range.selectNodeContents(el);const selection=getSelection();selection.removeAllRanges();selection.addRange(range); }
  }
  return { before: value, focused: document.activeElement === el, start: typeof el.selectionStart === 'number' ? el.selectionStart : undefined, end: typeof el.selectionEnd === 'number' ? el.selectionEnd : undefined };
}

export async function dispatchInteraction(operation, args, ctx) {
  if (!INTERACTION_OPERATIONS.has(operation)) throw fault('UNKNOWN_OPERATION', 'Unknown interaction operation.');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw fault('INVALID_ARGUMENT', 'Interaction arguments must be an object.');
  const mask = modifiers(args);
  if (args.frameId !== undefined && (typeof args.frameId !== 'string' || !args.frameId || args.frameId.length > 256)) {
    throw fault('INVALID_ARGUMENT', 'frameId must be a bounded CDP frame identifier.');
  }
  if (operation === 'drop_data') {
    selector(args.selector);
    if (!args.data || typeof args.data !== 'object' || Array.isArray(args.data)) throw fault('INVALID_ARGUMENT', 'data must be a MIME type to string map.');
    const entries = Object.entries(args.data);
    if (!entries.length || entries.length > 32 || entries.some(([type, value]) => !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(type) || type.length > 128 || typeof value !== 'string') ||
        new TextEncoder().encode(JSON.stringify(args.data)).length > 1024 * 1024) {
      throw fault('INVALID_ARGUMENT', 'Drop data must contain 1-32 MIME strings totaling at most 1 MiB.');
    }
    return dom(ctx, dropDOM, [{ selector: args.selector, data: args.data }], args.frameId);
  }
  if (operation === 'scroll' && args.deltaX === undefined && args.deltaY === undefined) {
    if (args.selector !== undefined) selector(args.selector);
    const x = number(args.x ?? 0, 'x scroll delta', -100000, 100000);
    const y = number(args.y ?? 0, 'y scroll delta', -100000, 100000);
    return dom(ctx, scrollDOM, [{ selector: args.selector, x, y, intoView: args.selector !== undefined && args.x === undefined && args.y === undefined }], args.frameId);
  }
  await checked(ctx, true);
  await topFrame(ctx, args.frameId);
  const result = { input: 'CDP', trusted: true, landed: null, note: 'Browser-protocol input; OS focus and application handling are not guaranteed.' };
  if (operation === 'type_text') {
    selector(args.selector);
    if (typeof args.text !== 'string' || args.text.length > 100000 || (args.clear !== undefined && typeof args.clear !== 'boolean')) throw fault('INVALID_ARGUMENT', 'Bounded text and optional boolean clear are required.');
    const before = await dom(ctx, focusText, [args]);
    if (!before.focused) throw fault('INPUT_NOT_FOCUSED', 'Target did not receive DOM focus.');
    await event(ctx, 'Input.insertText', { text: args.text });
    const measured = await dom(ctx, focusText, [{ ...args, read: true }]);
    const expected = args.clear ? args.text : Number.isInteger(before.start) && Number.isInteger(before.end) ? before.before.slice(0, before.start) + args.text + before.before.slice(before.end) : null;
    result.actual = measured.actual; result.expected = expected; result.landed = expected === null ? null : measured.actual === expected;
  } else if (operation === 'press_key') {
    const key = keyParams(args, mask);
    await pairedEvents(
      () => event(ctx, 'Input.dispatchKeyEvent', { type: 'keyDown', ...key, ...(key.key.length === 1 && !(mask & 7) ? { text: key.key } : {}) }),
      async () => {},
      () => event(ctx, 'Input.dispatchKeyEvent', { type: 'keyUp', ...key })
    );
  } else if (operation === 'drag') {
    const steps = number(args.steps ?? 8, 'steps', 1, 60);
    if (!Number.isInteger(steps)) throw fault('INVALID_ARGUMENT', 'steps must be an integer.');
    const fromArgs = args.from ?? { selector: args.startSelector };
    const toArgs = args.to ?? { selector: args.endSelector };
    if (!fromArgs || !toArgs || typeof fromArgs !== 'object' || typeof toArgs !== 'object') throw fault('INVALID_ARGUMENT', 'Drag endpoints are required.');
    if (fromArgs.frameId !== undefined || toArgs.frameId !== undefined) throw fault('UNSUPPORTED_FRAME', 'Drag endpoints cannot select separate frames.');
    const from = await point(ctx, fromArgs), to = await point(ctx, toArgs);
    let current = from;
    const mouse = params => event(ctx, 'Input.dispatchMouseEvent', { modifiers: mask, ...params });
    await mouse({ type: 'mouseMoved', ...from, button: 'none', buttons: 0 });
    await pairedEvents(
      () => mouse({ type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 }),
      async () => {
        for (let i = 1; i <= steps; i++) {
          current = { x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps };
          await mouse({ type: 'mouseMoved', ...current, button: 'left', buttons: 1 });
        }
      },
      () => mouse({ type: 'mouseReleased', ...current, button: 'left', buttons: 0, clickCount: 1 })
    );
    result.from = from; result.to = to; result.steps = steps;
  } else {
    const deltaX = operation === 'scroll' ? number(args.deltaX ?? 0, 'deltaX', -100000, 100000) : 0;
    const deltaY = operation === 'scroll' ? number(args.deltaY ?? 0, 'deltaY', -100000, 100000) : 0;
    const pos = await point(ctx, args);
    const mouse = params => event(ctx, 'Input.dispatchMouseEvent', { ...pos, modifiers: mask, ...params });
    if (operation === 'scroll') await mouse({ type: 'mouseWheel', deltaX, deltaY, button: 'none', buttons: 0 });
    else {
      await mouse({ type: 'mouseMoved', button: 'none', buttons: 0 });
      if (operation !== 'hover') {
        const button = operation === 'right_click' ? 'right' : 'left';
        for (let clickCount = 1; clickCount <= (operation === 'double_click' ? 2 : 1); clickCount++) {
          await pairedEvents(
            () => mouse({ type: 'mousePressed', button, buttons: button === 'right' ? 2 : 1, clickCount }),
            async () => {},
            () => mouse({ type: 'mouseReleased', button, buttons: 0, clickCount })
          );
        }
      }
    }
    result.point = pos;
  }
  await checked(ctx);
  return result;
}

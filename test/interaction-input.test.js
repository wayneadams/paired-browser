import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { dispatchInteraction, INTERACTION_OPERATIONS } from '../extension/interaction.mjs';

function fixture() {
  const calls = [], domCalls = [], updates = [];
  const state = { active: true, windowId: 17, checks: 0 };
  const ctx = {
    tabId: 23, windowId: 17,
    chrome: { tabs: { update: (...args) => updates.push(args) }, windows: new Proxy({}, { get() { throw new Error('Window API is forbidden'); } }) },
    checked: async () => { state.checks++; return { id: 23, windowId: state.windowId, active: state.active }; },
    cdp: async (method, params) => {
      calls.push({ method, ...params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top' }, childFrames: [{ frame: { id: 'child' } }] } };
      if (state.fail?.(method, params)) throw Object.assign(new Error('CDP timeout'), { code: 'TIMEOUT' });
      state.after?.(method, params);
      return {};
    },
    runDOM: async (func, args, frameId) => {
      domCalls.push({ func: func.name, args, frameId });
      return { x: args[0].selector === '#end' ? 80 : args[0].x ?? 20, y: args[0].selector === '#end' ? 90 : args[0].y ?? 30, width: 100, height: 100 };
    }
  };
  return { ctx, calls, domCalls, updates, state };
}

test('assigned interactions plus pointer-click and text insertion are exported', () => {
  assert.deepEqual([...INTERACTION_OPERATIONS], ['press_key', 'pointer_click', 'type_text', 'hover', 'double_click', 'right_click', 'scroll', 'drag', 'drop_data']);
});

test('Ctrl+Shift+A uses virtual key/code and no shortcut text, then releases', async () => {
  const f = fixture();
  const result = await dispatchInteraction('press_key', { key: 'a', ctrl: true, shift: true }, f.ctx);
  assert.deepEqual(f.calls, [
    { method: 'Input.dispatchKeyEvent', type: 'keyDown', key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 10 },
    { method: 'Input.dispatchKeyEvent', type: 'keyUp', key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 10 }
  ]);
  assert.equal(result.input, 'CDP'); assert.equal(result.trusted, true); assert.equal(result.landed, null);
  assert.match(result.note, /OS focus.*not guaranteed/);
  assert.deepEqual(f.updates, []);
});

test('printable key text is only included in keyDown, navigation keys map correctly', async () => {
  for (const [key, code, vk, text] of [['9', 'Digit9', 57, '9'], ['Space', 'Space', 32, ' '], ['ArrowDown', 'ArrowDown', 40, undefined], ['F12', 'F12', 123, undefined]]) {
    const f = fixture();
    await dispatchInteraction('press_key', { key }, f.ctx);
    assert.equal(f.calls[0].code, code); assert.equal(f.calls[0].windowsVirtualKeyCode, vk);
    assert.equal(f.calls[0].text, text); assert.equal(f.calls[1].text, undefined);
  }
});

test('failed keyDown is not repeated but keyUp is attempted once', async () => {
  const f = fixture(); f.state.fail = (_, p) => p.type === 'keyDown';
  await assert.rejects(dispatchInteraction('press_key', { key: 'Enter' }, f.ctx), { code: 'TIMEOUT' });
  assert.deepEqual(f.calls.map(c => c.type), ['keyDown', 'keyUp']);
});

test('Shift text and punctuation use meaningful CDP key codes', async () => {
  const f = fixture();
  await dispatchInteraction('press_key', { key: 'a', shift: true }, f.ctx);
  assert.equal(f.calls[0].key, 'A'); assert.equal(f.calls[0].text, 'A');
  f.calls.length = 0;
  await dispatchInteraction('press_key', { key: '?' }, f.ctx);
  assert.equal(f.calls[0].key, '?'); assert.equal(f.calls[0].code, 'Slash');
  assert.equal(f.calls[0].windowsVirtualKeyCode, 191);
});

test('initial stale route fails before any CDP or DOM use', async () => {
  const f = fixture(); f.state.windowId = 99;
  await assert.rejects(dispatchInteraction('press_key', { key: 'Enter' }, f.ctx), { code: 'ROUTE_STALE' });
  assert.deepEqual(f.calls, []); assert.deepEqual(f.domCalls, []);
});

test('key that activates another tab prevents unsafe release and discloses cleanup error', async () => {
  const f = fixture(); f.state.after = (_, p) => { if (p.type === 'keyDown') f.state.active = false; };
  const error = await dispatchInteraction('press_key', { key: 'Tab', ctrl: true }, f.ctx).catch(e => e);
  assert.equal(error.code, 'FOREGROUND_REQUIRED');
  assert.deepEqual(f.calls.map(c => c.type), ['keyDown']);
  assert.deepEqual(f.updates, []);
});

test('release timeout stops double-click without replay or a second press', async () => {
  const f = fixture(); f.state.fail = (_, p) => p.type === 'mouseReleased';
  await assert.rejects(dispatchInteraction('double_click', { x: 20, y: 30 }, f.ctx), { code: 'TIMEOUT' });
  assert.deepEqual(f.calls.map(c => c.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
});

test('failed mouse press still attempts one release without drag moves', async () => {
  const f = fixture(); f.state.fail = (_, p) => p.type === 'mousePressed';
  await assert.rejects(dispatchInteraction('drag', { startSelector: '#a', endSelector: '#end' }, f.ctx), { code: 'TIMEOUT' });
  assert.deepEqual(f.calls.map(c => c.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.equal(f.calls.at(-1).x, 20);
});

test('DOM route change is checked after mutation, with no replay', async () => {
  const f = fixture();
  f.ctx.runDOM = async () => { f.state.windowId = 99; return { input: 'DOM', trusted: false }; };
  await assert.rejects(dispatchInteraction('scroll', { y: 50 }, f.ctx), { code: 'ROUTE_STALE' });
  assert.deepEqual(f.calls, []);
});

test('numeric frame IDs and per-endpoint drag frame guesses are rejected', async () => {
  const f = fixture();
  await assert.rejects(dispatchInteraction('hover', { frameId: 0, x: 1, y: 1 }, f.ctx), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(dispatchInteraction('drag', { from: { selector: '#a', frameId: 'child' }, to: { selector: '#end' } }, f.ctx), { code: 'UNSUPPORTED_FRAME' });
  assert.deepEqual(f.calls, []);
});

test('drop rejects empty, nonstring, too many, and malformed MIME values', async () => {
  for (const data of [{}, { 'text/plain': 1 }, { bad: 'x' }, Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`text/x-${i}`, 'x']))]) {
    const f = fixture();
    await assert.rejects(dispatchInteraction('drop_data', { selector: '#a', data }, f.ctx), { code: 'INVALID_ARGUMENT' });
    assert.deepEqual(f.domCalls, []); assert.deepEqual(f.calls, []);
  }
});

test('inactive CDP input fails without DOM measurement, CDP, activation or window focus', async () => {
  for (const [operation, args] of [
    ['press_key', { key: 'Tab', activate: true }], ['hover', { selector: '#a' }],
    ['double_click', { x: 20, y: 30 }], ['right_click', { x: 20, y: 30 }],
    ['drag', { startSelector: '#a', endSelector: '#end' }], ['scroll', { x: 20, y: 30, deltaY: 50 }]
  ]) {
    const f = fixture(); f.state.active = false;
    await assert.rejects(dispatchInteraction(operation, args, f.ctx), { code: 'FOREGROUND_REQUIRED' });
    assert.deepEqual(f.calls, []); assert.deepEqual(f.domCalls, []); assert.deepEqual(f.updates, []);
  }
});

test('double click emits move, two press/release pairs with escalating clickCount', async () => {
  const f = fixture();
  await dispatchInteraction('double_click', { selector: '#a', alt: true, meta: true }, f.ctx);
  assert.deepEqual(f.calls.map(c => [c.type, c.button, c.buttons, c.clickCount]), [
    ['mouseMoved', 'none', 0, undefined], ['mousePressed', 'left', 1, 1], ['mouseReleased', 'left', 0, 1],
    ['mousePressed', 'left', 1, 2], ['mouseReleased', 'left', 0, 2]
  ]);
  for (const c of f.calls) { assert.equal(c.x, 20); assert.equal(c.y, 30); assert.equal(c.modifiers, 5); }
});

test('right click uses CDP right button/buttons=2, hover sends only mouseMoved', async () => {
  const f = fixture();
  await dispatchInteraction('right_click', { x: 7.5, y: 12 }, f.ctx);
  assert.equal(f.calls[1].button, 'right'); assert.equal(f.calls[1].buttons, 2);
  assert.equal(f.calls[2].buttons, 0); assert.equal(f.calls[1].x, 7.5);
  f.calls.length = 0;
  await dispatchInteraction('hover', { x: 5, y: 6 }, f.ctx);
  assert.deepEqual(f.calls.map(c => c.type), ['mouseMoved']);
});

test('drag interpolates bounded coordinates, retains left button, and releases at destination', async () => {
  const f = fixture();
  await dispatchInteraction('drag', { startSelector: '#a', endSelector: '#end', steps: 3, ctrl: true }, f.ctx);
  assert.deepEqual(f.calls.map(c => [c.type, c.x, c.y, c.buttons]), [
    ['mouseMoved', 20, 30, 0], ['mousePressed', 20, 30, 1],
    ['mouseMoved', 40, 50, 1], ['mouseMoved', 60, 70, 1], ['mouseMoved', 80, 90, 1], ['mouseReleased', 80, 90, 0]
  ]);
  assert.ok(f.calls.every(c => c.modifiers === 2));
  assert.ok(f.state.checks >= f.calls.length);
});

test('failed drag move releases once at last attempted point and never replays', async () => {
  const f = fixture(); f.state.fail = (_, p) => p.type === 'mouseMoved' && p.buttons === 1;
  await assert.rejects(dispatchInteraction('drag', { from: { x: 10, y: 20 }, to: { x: 40, y: 50 }, steps: 3 }, f.ctx), { code: 'TIMEOUT' });
  assert.deepEqual(f.calls.map(c => c.type), ['mouseMoved', 'mousePressed', 'mouseMoved', 'mouseReleased']);
  assert.equal(f.calls[3].x, 20); assert.equal(f.calls[3].y, 30);
});

test('mid-drag route change refuses subsequent moves AND stale-route release', async () => {
  const f = fixture(); f.state.after = (_, p) => { if (p.type === 'mousePressed') f.state.windowId = 99; };
  const error = await dispatchInteraction('drag', { startSelector: '#a', endSelector: '#end' }, f.ctx).catch(e => e);
  assert.equal(error.code, 'ROUTE_STALE'); assert.equal(error.cleanupError.code, 'ROUTE_STALE');
  assert.deepEqual(f.calls.map(c => c.type), ['mouseMoved', 'mousePressed']);
});

test('tab becoming inactive during geometry measurement prevents first mouse event', async () => {
  const f = fixture(); const original = f.ctx.runDOM;
  f.ctx.runDOM = async (...args) => { const value = await original(...args); f.state.active = false; return value; };
  await assert.rejects(dispatchInteraction('hover', { selector: '#a' }, f.ctx), { code: 'FOREGROUND_REQUIRED' });
  assert.deepEqual(f.calls, []);
});

test('non-top CDP frame input is rejected; proved top-frame identifier accepted', async () => {
  for (const operation of ['hover', 'double_click', 'right_click', 'drag', 'press_key']) {
    const f = fixture();
    await assert.rejects(dispatchInteraction(operation, { frameId: 'child', key: 'Enter', x: 20, y: 30 }, f.ctx), { code: 'UNSUPPORTED_FRAME' });
    assert.deepEqual(f.calls.map(c => c.method), ['Page.getFrameTree']); assert.deepEqual(f.domCalls, []);
  }
  const f = fixture(); await dispatchInteraction('hover', { frameId: 'top', x: 1, y: 2 }, f.ctx);
  assert.equal(f.calls.at(-1).type, 'mouseMoved');
});

test('wheel emits measured coordinates, finite deltas, modifier flags', async () => {
  const f = fixture();
  await dispatchInteraction('scroll', { x: 20, y: 30, deltaX: -2, deltaY: 100, shift: true }, f.ctx);
  assert.deepEqual(f.calls, [{ method: 'Input.dispatchMouseEvent', x: 20, y: 30, modifiers: 8, type: 'mouseWheel', deltaX: -2, deltaY: 100, button: 'none', buttons: 0 }]);
});

test('invalid and unbounded arguments never dispatch input', async () => {
  for (const [operation, args] of [
    ['hover', { x: NaN, y: 0 }], ['hover', { x: Infinity, y: 0 }], ['hover', { x: 100, y: 10 }],
    ['hover', { selector: '#a', x: 0, y: 0 }], ['hover', { x: 0, y: -1 }],
    ['drag', { steps: 61 }], ['drag', { steps: 1.5 }], ['press_key', { key: 'Unknown' }],
    ['press_key', { key: 'a', ctrl: 'true' }], ['press_key', { key: 'a', code: 'bad code' }],
    ['scroll', { x: 1, y: 1, deltaY: Infinity }], ['scroll', { x: Infinity }],
    ['drop_data', { selector: '#a', data: { 'text/plain': 'a'.repeat(1024 * 1024) } }]
  ]) {
    const f = fixture();
    await assert.rejects(dispatchInteraction(operation, args, f.ctx));
    assert.equal(f.calls.filter(c => c.method.startsWith('Input.')).length, 0);
  }
});

test('serialized DOM geometry is self-contained, clipped, and hit-tested without scrolling', async () => {
  const f = fixture();
  const element = { disabled: false, getBoundingClientRect: () => ({ left: -10, right: 50, top: 10, bottom: 70 }), contains: other => other.child === true };
  const sandbox = { innerWidth: 100, innerHeight: 100, getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }), document: { querySelectorAll: () => [element], elementFromPoint: () => ({ child: true }) } };
  f.ctx.runDOM = async (func, args) => vm.runInNewContext(`(${func.toString()})(...args)`, { ...sandbox, args });
  const result = await dispatchInteraction('hover', { selector: '#a' }, f.ctx);
  assert.deepEqual(result.point, { x: 25, y: 40 });
  sandbox.document.elementFromPoint = () => ({});
  await assert.rejects(dispatchInteraction('hover', { selector: '#a' }, f.ctx), { code: 'ELEMENT_OBSCURED' });
  sandbox.document.querySelectorAll = () => [element, element];
  await assert.rejects(dispatchInteraction('hover', { selector: '#a' }, f.ctx), { code: 'ELEMENT_AMBIGUOUS' });
});

test('DOM scroll selected frame is serializable, disclosed synthetic, and allowed inactive', async () => {
  const f = fixture(); f.state.active = false;
  const target = { scrollLeft: 4, scrollTop: 5, scrollBy: function (p) { this.scrollLeft += p.left; this.scrollTop += p.top; assert.equal(p.behavior, 'instant'); } };
  f.ctx.runDOM = async (func, args, frameId) => {
    assert.equal(frameId, 'child');
    return vm.runInNewContext(`(${func.toString()})(...args)`, { args, document: { scrollingElement: target } });
  };
  const result = await dispatchInteraction('scroll', { x: 3, y: 20, frameId: 'child' }, f.ctx);
  assert.equal(result.input, 'DOM'); assert.equal(result.trusted, false); assert.equal(result.moved, true);
  assert.equal(result.after.x, 7); assert.equal(result.after.y, 25); assert.deepEqual(f.calls, []);
});

test('DOM drop serializes helper with MIME strings, selected frame, and no trusted claim', async () => {
  const f = fixture(), events = [];
  class Transfer { constructor() { this.values = {}; } setData(type, value) { this.values[type] = value; } }
  class Drag { constructor(type, options) { this.type = type; Object.assign(this, options); } }
  const target = { getBoundingClientRect: () => ({ left: 10, top: 20, width: 30, height: 40 }), dispatchEvent: event => { events.push(event); return false; } };
  f.ctx.runDOM = async (func, args, frameId) => {
    assert.equal(frameId, 'child');
    return vm.runInNewContext(`(${func.toString()})(...args)`, { args, DataTransfer: Transfer, DragEvent: Drag, document: { querySelectorAll: () => [target] } });
  };
  const result = await dispatchInteraction('drop_data', { selector: '#drop', frameId: 'child', data: { 'text/plain': 'hello', 'text/html': '<b>hello</b>' } }, f.ctx);
  assert.equal(result.trusted, false); assert.equal(result.landed, null);
  assert.deepEqual(events.map(e => e.type), ['dragenter', 'dragover', 'drop']);
  assert.deepEqual(events[2].dataTransfer.values, { 'text/plain': 'hello', 'text/html': '<b>hello</b>' });
  assert.equal(events[2].clientX, 25); assert.equal(events[2].clientY, 40); assert.deepEqual(f.calls, []);
});

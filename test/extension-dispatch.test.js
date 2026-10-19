import test from 'node:test';
import assert from 'node:assert/strict';

function event() {
  const listeners = [];
  return { addListener(fn) { listeners.push(fn); }, fire(...args) { for (const fn of listeners) fn(...args); } };
}

const nativeMessage = event();
const tab = { id: 7, windowId: 3, url: 'https://example.com', title: 'Example', active: false };
let current = { ...tab }, creation, update, scriptCalls = 0, movedAfterScript = false, removed = false;
const cdpCalls = [];
const store = { get: async () => ({}), set: async () => {} };
globalThis.chrome = {
  storage: { local: store, session: store },
  runtime: {
    getURL: value => `chrome-extension://test/${value}`, onMessage: event(),
    connectNative: () => ({ onMessage: nativeMessage, onDisconnect: event(), postMessage(message) {
      if (message.kind === 'hello' || message.kind === 'inventory') queueMicrotask(() => nativeMessage.fire({ version: 1, kind: `${message.kind}.ack`, id: message.id }));
    } })
  },
  alarms: { create() {}, clear() {}, onAlarm: event() },
  windows: { get: async () => ({ id: 3, type: 'normal' }), getAll: async () => [], onCreated: event(), onRemoved: event() },
  tabs: {
    get: async () => { if (removed) throw new Error('No tab'); return current; },
    create: async options => { creation = options; removed = false; return current; },
    query: async () => [current], remove: async () => { removed = true; },
    update: async (id, options) => { update = { id, ...options }; },
    onCreated: event(), onUpdated: event(), onActivated: event(), onAttached: event(), onDetached: event(), onRemoved: event()
  },
  scripting: { executeScript: async () => { scriptCalls++; if (movedAfterScript) current = { ...tab, windowId: 4 }; return [{ result: { input: 'synthetic DOM click', trusted: false } }]; } },
  debugger: { onEvent: event(), onDetach: event(), attach: async () => {}, detach: async () => {}, sendCommand: async (target, method, params) => {
    cdpCalls.push({ target, method, params });
    if (method === 'Page.captureScreenshot') return { data: 'aW1hZ2U=' };
    if (method === 'Runtime.evaluate') return { result: { type: 'number', value: 42 } };
    return {};
  } }
};
const { dispatch } = await import('../extension/worker.js');
await new Promise(resolve => setTimeout(resolve, 10));
const authorized = { tabId: 7, authorization: { sessionId: 's', pageId: 'p', tabId: 7 } };

test('dispatch enforces explicit routing and authorization without input side effects', async () => {
  await assert.rejects(dispatch({ operation: 'click', windowId: 4, args: authorized }), { code: 'ROUTE_STALE' });
  await assert.rejects(dispatch({ operation: 'click', windowId: 3, args: { tabId: 7 } }), { code: 'NOT_OWNED' });
  assert.equal(scriptCalls, 0);
});

test('open is background by default and uses the routed window', async () => {
  const result = await dispatch({ operation: 'open', windowId: 3, args: { url: 'https://example.com' } });
  assert.deepEqual(creation, { windowId: 3, url: 'https://example.com', active: false });
  assert.equal(result.tabId, 7);
  await assert.rejects(dispatch({ operation: 'open', windowId: 3, args: { url: 'edge://settings' } }), { code: 'URL_DENIED' });
});

test('activate changes only tab active state, not window focus', async () => {
  await dispatch({ operation: 'activate', windowId: 3, args: authorized });
  assert.deepEqual(update, { id: 7, active: true });
});

test('post-operation tab movement is reported without replay', async () => {
  movedAfterScript = true;
  await assert.rejects(dispatch({ operation: 'click', windowId: 3, args: authorized }), { code: 'ROUTE_STALE' });
  assert.equal(scriptCalls, 1);
  current = { ...tab };
  movedAfterScript = false;
});

test('close verifies removal', async () => {
  assert.deepEqual(await dispatch({ operation: 'close', windowId: 3, args: authorized }), { closed: true, tabId: 7 });
  removed = false;
});

test('screenshot uses bounded CDP capture without viewport or focus mutation', async () => {
  const result = await dispatch({ operation: 'screenshot', windowId: 3, args: authorized });
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.data, 'aW1hZ2U=');
  const capture = cdpCalls.find(call => call.method === 'Page.captureScreenshot');
  assert.deepEqual(capture.target, { tabId: 7 });
  assert.equal(capture.params.format, 'png');
  assert.equal(capture.params.fromSurface, true);
  assert.equal(capture.params.captureBeyondViewport, false);
  assert.ok(cdpCalls.every(call => !/bringToFront|DeviceMetrics|WindowBounds|FocusEmulation/.test(call.method)));
});

test('evaluate uses CDP by-value results with no trusted user gesture', async () => {
  assert.deepEqual(await dispatch({ operation: 'evaluate', windowId: 3, args: { ...authorized, expression: '6 * 7' } }),
    { value: 42, type: 'number', unserializableValue: undefined });
  assert.equal(cdpCalls.find(call => call.method === 'Runtime.evaluate').params.userGesture, false);
});

test('console, network, and dialogs return bounded attachment-era observations', async () => {
  chrome.debugger.onEvent.fire({ tabId: 7 }, 'Runtime.consoleAPICalled', { type: 'log', timestamp: 1, args: [{ value: 'hello' }] });
  chrome.debugger.onEvent.fire({ tabId: 7 }, 'Network.requestWillBeSent', { requestId: 'r', timestamp: 2, request: { url: 'https://example.com', method: 'GET' } });
  chrome.debugger.onEvent.fire({ tabId: 7 }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Proceed?' });
  assert.equal((await dispatch({ operation: 'console', windowId: 3, args: authorized })).messages[0].text, 'hello');
  assert.equal((await dispatch({ operation: 'network', windowId: 3, args: authorized })).requests[0].requestId, 'r');
  assert.equal((await dispatch({ operation: 'dialog', windowId: 3, args: authorized })).dialog.message, 'Proceed?');
  await dispatch({ operation: 'dialog', windowId: 3, args: { ...authorized, accept: false } });
  assert.equal(cdpCalls.at(-1).method, 'Page.handleJavaScriptDialog');
});

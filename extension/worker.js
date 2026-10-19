import { HOST, allowedUrl, assertScope, assertAuthorization, fault, resultMessages, tabInfo, withTimeout } from './core.mjs';
import { domOperation } from './dom.mjs';
const capabilities = ['open', 'tabs', 'close', 'snapshot', 'evaluate', 'click', 'fill', 'select', 'screenshot', 'console', 'network', 'dialog', 'activate'];

const epoch = crypto.randomUUID();
const registrationUrl = chrome.runtime.getURL('registration.html');
let profileId, bridgeId, port, helloReady = false, retries = 0, retryTimer, helloTimer;
let inventoryQueue = Promise.resolve();
const inventoryWaiters = new Map();
const registrations = new Map();
const mappedWindows = new Set();
const debuggers = new Map();
const identity = () => ({ version: 1, bridgeId, profileId, epoch });
const initialized = (async () => {
  const saved = await chrome.storage.local.get('profileId');
  profileId = saved.profileId || crypto.randomUUID();
  if (!saved.profileId) await chrome.storage.local.set({ profileId });
  const session = await chrome.storage.session.get('registrations');
  for (const record of session.registrations || []) registrations.set(record.windowId, record);
})();

async function saveRegistrations() {
  await chrome.storage.session.set({ registrations: [...registrations.values()] });
}

function post(message, target = port) {
  if (!target || target !== port) throw fault('BRIDGE_DISCONNECTED', 'Native bridge is disconnected.');
  const envelope = { ...identity(), ...message };
  if (new TextEncoder().encode(JSON.stringify(envelope)).length > 1024 * 1024 - 4096) {
    throw fault('MESSAGE_TOO_LARGE', 'Native control message exceeds the framing limit.');
  }
  target.postMessage(envelope);
}

function reconnect() {
  if (retryTimer) return;
  // A bounded delay, not a bounded number of attempts. Alarms survive worker suspension.
  const delay = Math.min(30000, 1000 * 2 ** Math.min(retries++, 5));
  retryTimer = setTimeout(() => { retryTimer = undefined; connect(); }, delay);
  chrome.alarms.create('bridge-reconnect', { delayInMinutes: 1 });
}

async function connect() {
  await initialized;
  if (port) return;
  bridgeId = crypto.randomUUID();
  mappedWindows.clear();
  helloReady = false;
  try {
    const connection = chrome.runtime.connectNative(HOST);
    port = connection;
    connection.onDisconnect.addListener(() => {
      // Read lastError to suppress the unchecked-error warning; never replay a command.
      const reason = chrome.runtime.lastError?.message;
      if (reason) console.warn('Native bridge disconnected:', reason);
      if (port !== connection) return;
      clearTimeout(helloTimer);
      port = undefined;
      helloReady = false;
      for (const waiter of inventoryWaiters.values()) waiter.reject(fault('BRIDGE_DISCONNECTED', 'Inventory acknowledgement interrupted.'));
      inventoryWaiters.clear();
      reconnect();
    });
    connection.onMessage.addListener(message => {
      if (connection !== port || message.version !== 1) return;
      if (message.kind === 'hello.ack') {
        clearTimeout(helloTimer);
        helloReady = true;
        retries = 0;
        chrome.alarms.clear('bridge-reconnect');
        registerWindows().catch(error => console.warn('Registration:', error.message));
      } else if (message.kind === 'inventory.ack') {
        inventoryWaiters.get(message.id)?.resolve();
        inventoryWaiters.delete(message.id);
      } else if (message.kind === 'command') {
        handleCommand(message, connection);
      }
    });
    helloTimer = setTimeout(() => { if (port === connection && !helloReady) connection.disconnect(); }, 10000);
    post({ kind: 'hello', capabilities, extensionVersion: chrome.runtime.getManifest?.().version || '0.1.0' }, connection);
  } catch (error) { port = undefined; console.warn(error.message); reconnect(); }
}

function inventory() {
  const task = inventoryQueue.catch(() => {}).then(async () => {
    if (!helloReady || !port) throw fault('BRIDGE_DISCONNECTED', 'Hello has not been acknowledged.');
    const windows = (await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })).map(window => ({
      windowId: window.id, tabs: (window.tabs || []).map(tab => ({ tabId: tab.id, url: tab.url || '', title: tab.title || '', active: !!tab.active }))
    }));
    const id = crypto.randomUUID();
    let resolve, reject;
    const ack = new Promise((yes, no) => { resolve = yes; reject = no; });
    inventoryWaiters.set(id, { resolve, reject });
    try {
      post({ kind: 'inventory', id, windows });
      await withTimeout(ack, 10000, 'INVENTORY_TIMEOUT');
    } finally { inventoryWaiters.delete(id); }
  });
  inventoryQueue = task;
  return task;
}

async function validRegistration(record) {
  if (!record) return false;
  try {
    const tab = await chrome.tabs.get(record.tabId);
    return tab.windowId === record.windowId && tab.url === `${registrationUrl}?nonce=${record.nonce}`;
  } catch { return false; }
}

let registrationTask, registrationAgain = false;
function registerWindows() {
  if (registrationTask) { registrationAgain = true; return registrationTask; }
  registrationTask = (async () => {
    await inventory();
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    for (const window of windows) {
      if (mappedWindows.has(window.id)) continue;
      let record = registrations.get(window.id);
      if (!(await validRegistration(record))) {
        const nonce = crypto.randomUUID();
        const tab = await chrome.tabs.create({ windowId: window.id, url: `${registrationUrl}?nonce=${nonce}`, active: false });
        record = { windowId: window.id, tabId: tab.id, nonce };
        registrations.set(window.id, record);
        await saveRegistrations();
      }
      // New probe membership must be accepted before its direct native map call.
      await inventory();
      // Extension pages receive runtime broadcasts, not tabs.sendMessage content-script messages.
      chrome.runtime.sendMessage({ kind: 'registration.retry', tabId: record.tabId }).catch(() => {});
    }
  })().finally(() => {
    registrationTask = undefined;
    if (registrationAgain && helloReady) {
      registrationAgain = false;
      registerWindows().catch(error => console.warn('Registration:', error.message));
    }
  });
  return registrationTask;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!['registration.context', 'registration.complete'].includes(message.kind)) return;
  (async () => {
    await initialized;
    const record = registrations.get(message.windowId);
    if (!record || record.tabId !== message.tabId || record.nonce !== message.nonce ||
        (sender.tab && (sender.tab.id !== record.tabId || sender.tab.windowId !== record.windowId)) ||
        sender.url !== `${registrationUrl}?nonce=${record.nonce}` || !(await validRegistration(record))) {
      return { ok: false, error: 'This is not the current owned pairing page.' };
    }
    if (!helloReady) return { ok: false, error: 'The native broker is not connected. Select Retry after it starts.' };
    if (message.kind === 'registration.context') {
      await inventory();
      if (!(await validRegistration(record))) return { ok: false, error: 'Registration tab moved.' };
      return { ok: true, ...record, identity: identity() };
    }
    if (message.identity?.bridgeId !== bridgeId || message.identity?.epoch !== epoch || message.identity?.profileId !== profileId) {
      return { ok: false, error: 'Bridge identity changed.' };
    }
    if (!(await validRegistration(record))) return { ok: false, error: 'Registration tab moved.' };
    mappedWindows.add(record.windowId);
    await chrome.tabs.remove(record.tabId);
    registrations.delete(record.windowId);
    await saveRegistrations();
    await inventory();
    return { ok: true };
  })().then(respond, error => respond({ ok: false, error: error.message }));
  return true;
});

async function checkedTab(windowId, tabId) {
  let tab;
  try { tab = await chrome.tabs.get(tabId); }
  catch { throw fault('ROUTE_STALE', 'The routed tab no longer exists.'); }
  return assertScope(tab, windowId, tabId);
}

async function cdp(tabId, method, params = {}, code = 'DEBUGGER_TIMEOUT', timeout = 8000) {
  return withTimeout(chrome.debugger.sendCommand({ tabId }, method, params), timeout, code);
}

async function debuggerFor(tabId) {
  const existing = debuggers.get(tabId);
  if (existing) { await existing.ready; return existing; }
  const state = { console: [], network: [], dialog: null };
  state.ready = (async () => {
    await withTimeout(chrome.debugger.attach({ tabId }, '1.3'), 8000);
    await cdp(tabId, 'Runtime.enable');
    await cdp(tabId, 'Network.enable');
    await cdp(tabId, 'Page.enable');
  })();
  debuggers.set(tabId, state);
  try { await state.ready; return state; }
  catch (error) {
    debuggers.delete(tabId);
    chrome.debugger.detach({ tabId }).catch(() => {});
    throw fault('DEBUGGER_UNAVAILABLE', error.message);
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const state = debuggers.get(source.tabId);
  if (!state) return;
  if (method === 'Runtime.consoleAPICalled') state.console.push({ type: params.type, timestamp: params.timestamp,
    text: (params.args || []).map(arg => arg.value === undefined ? arg.description || arg.type : String(arg.value)).join(' ').slice(0, 16000) });
  if (method === 'Runtime.exceptionThrown') state.console.push({ type: 'error', timestamp: params.timestamp, text: params.exceptionDetails?.text });
  if (method === 'Network.requestWillBeSent') state.network.push({ event: 'request', requestId: params.requestId, url: params.request.url,
    method: params.request.method, timestamp: params.timestamp });
  if (method === 'Network.responseReceived') state.network.push({ event: 'response', requestId: params.requestId, url: params.response.url,
    status: params.response.status, mimeType: params.response.mimeType, timestamp: params.timestamp });
  if (method === 'Network.loadingFailed') state.network.push({ event: 'failed', requestId: params.requestId, error: params.errorText });
  if (method === 'Page.javascriptDialogOpening') state.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt };
  if (method === 'Page.javascriptDialogClosed') state.dialog = null;
  if (state.console.length > 300) state.console.splice(0, state.console.length - 300);
  if (state.network.length > 500) state.network.splice(0, state.network.length - 500);
});
chrome.debugger.onDetach.addListener(source => { debuggers.delete(source.tabId); });

export async function dispatch(command) {
  const { operation, windowId, args = {} } = command;
  if (!Number.isInteger(windowId)) throw fault('INVALID_ARGUMENT', 'Explicit integer windowId is required.');
  const window = await chrome.windows.get(windowId);
  if (window.type !== 'normal') throw fault('ROUTE_STALE', 'Only normal browser windows are routed.');
  if (operation === 'open') {
    if (!allowedUrl(args.url)) throw fault('URL_DENIED', 'Only HTTP(S), file, and about:blank URLs may be opened.');
    const tab = await chrome.tabs.create({ windowId, url: args.url, active: args.background === false });
    const checked = await checkedTab(windowId, tab.id);
    await inventory();
    return tabInfo(checked);
  }
  if (operation === 'tabs') {
    const tabs = await chrome.tabs.query({ windowId });
    return { tabs: tabs.map(tabInfo) };
  }
  assertAuthorization(args);
  const tabId = args.tabId;
  await checkedTab(windowId, tabId);
  let result;
  if (operation === 'close') {
    await chrome.tabs.remove(tabId);
    // Closed tabs cannot be checked afterward; a surviving ID is an uncertain result.
    let survivor;
    try { survivor = await chrome.tabs.get(tabId); } catch { /* Expected removal. */ }
    if (survivor) throw fault('ROUTE_STALE', 'Tab still exists after close.');
    await inventory();
    return { closed: true, tabId };
  }
  try {
    if (operation === 'activate') {
      await chrome.tabs.update(tabId, { active: true });
      result = { active: true, tabId, windowFocused: false };
    } else if (['snapshot', 'click', 'fill', 'select'].includes(operation)) {
      const frames = await withTimeout(chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: domOperation, args: [operation, args] }), 10000);
      result = frames[0]?.result;
      if (result?.__error) throw fault(result.__error.code, result.__error.message);
      if (result === undefined) throw fault('SCRIPT_UNAVAILABLE', 'The page returned no script result.');
    } else if (['evaluate', 'screenshot', 'console', 'network', 'dialog'].includes(operation)) {
      const state = await debuggerFor(tabId);
      await checkedTab(windowId, tabId);
      if (operation === 'evaluate') {
        const expression = args.expression || args.function || args.code;
        if (typeof expression !== 'string') throw fault('INVALID_ARGUMENT', 'JavaScript expression is required.');
        const evaluation = await cdp(tabId, 'Runtime.evaluate', {
          expression: `(() => { const value = (${expression}); return typeof value === 'function' ? value() : value; })()`,
          awaitPromise: true, returnByValue: true, userGesture: false
        }, 'EVALUATION_TIMEOUT');
        if (evaluation.exceptionDetails) throw fault('EVALUATION_ERROR', evaluation.exceptionDetails.exception?.description || evaluation.exceptionDetails.text);
        result = { value: evaluation.result?.value, type: evaluation.result?.type,
          unserializableValue: evaluation.result?.unserializableValue };
      } else if (operation === 'screenshot') {
        const capture = await cdp(tabId, 'Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }, 'CAPTURE_UNAVAILABLE');
        result = { mimeType: 'image/png', data: capture.data };
      } else if (operation === 'console') result = { messages: [...state.console], since: 'debugger attachment', bounded: 300 };
      else if (operation === 'network') result = { requests: [...state.network], since: 'debugger attachment', bounded: 500 };
      else {
        if (typeof args.accept !== 'boolean') result = { dialog: state.dialog };
        else {
          await cdp(tabId, 'Page.handleJavaScriptDialog', { accept: args.accept, promptText: args.promptText || '' });
          result = { handled: true };
        }
      }
    } else throw fault('UNKNOWN_OPERATION', `Unsupported operation: ${operation}`);
  } finally { await checkedTab(windowId, tabId); }
  return result;
}

async function handleCommand(command, connection) {
  if (!helloReady) return;
  let payload;
  try { payload = { result: await dispatch(command) }; }
  catch (error) { payload = { error: { code: error.code || 'EXTENSION_ERROR', message: error.message, ...(error.details===undefined?{}:{details:error.details}) } }; }
  // A disconnected connection is never used to replay mutations or their results.
  if (port !== connection) return;
  try {
    for (const message of resultMessages(identity(), command.id, payload)) post(message, connection);
  } catch (error) {
    try { post({ kind: 'result', id: command.id, error: { code: error.code || 'TRANSPORT_ERROR', message: error.message } }, connection); }
    catch { /* The broker owns timeout and uncertainty reporting. */ }
  }
}

let inventoryRefreshTimer;
function refreshInventory() {
  if (!helloReady || inventoryRefreshTimer) return;
  inventoryRefreshTimer = setTimeout(() => {
    inventoryRefreshTimer = undefined;
    inventory().catch(error => console.warn('Inventory:', error.message));
  }, 100);
}
chrome.tabs.onCreated.addListener(refreshInventory);
chrome.tabs.onUpdated.addListener((tabId, change) => { if (change.url || change.status === 'complete') refreshInventory(); });
chrome.tabs.onActivated.addListener(refreshInventory);
chrome.tabs.onAttached.addListener(refreshInventory);
chrome.tabs.onDetached.addListener(refreshInventory);
chrome.tabs.onRemoved.addListener(tabId => {
  debuggers.delete(tabId);
  for (const [windowId, record] of registrations) if (record.tabId === tabId) registrations.delete(windowId);
  saveRegistrations().catch(() => {});
  refreshInventory();
});
chrome.windows.onCreated.addListener(window => {
  if (window.type === 'normal' && helloReady) registerWindows().catch(error => console.warn(error.message));
});
chrome.windows.onRemoved.addListener(windowId => { registrations.delete(windowId); mappedWindows.delete(windowId); saveRegistrations().catch(() => {}); refreshInventory(); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'bridge-reconnect') connect(); });
connect();

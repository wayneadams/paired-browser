import { HOST, allowedUrl, assertScope, assertAuthorization, fault, resultMessages, tabInfo, withTimeout } from './core.mjs';
import { domOperation } from './dom.mjs';
import { INTERACTION_OPERATIONS, dispatchInteraction } from './interaction.mjs';
import { FORM_OPERATIONS, dispatchForm } from './forms.mjs';
import { NAVIGATION_OPERATIONS, dispatchNavigation } from './navigation.mjs';
import { FILE_OPERATIONS, dispatchFile } from './files.mjs';
import { CaptureController } from './capture.mjs';
const captures=new CaptureController();
const capabilities = ['open', 'tabs', 'close', 'snapshot', 'evaluate', 'click', 'fill', 'select', 'screenshot', 'console', 'network', 'dialog', 'activate', ...INTERACTION_OPERATIONS, ...FORM_OPERATIONS, ...NAVIGATION_OPERATIONS, ...FILE_OPERATIONS, 'internal_inventory', 'internal_pairing_activate'];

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
    post({ kind: 'hello', capabilities, metadataVersion: 2, extensionVersion: chrome.runtime.getManifest?.().version || '0.2.1' }, connection);
  } catch (error) { port = undefined; console.warn(error.message); reconnect(); }
}

function inventory() {
  const task = inventoryQueue.catch(() => {}).then(async () => {
    if (!helloReady || !port) throw fault('BRIDGE_DISCONNECTED', 'Hello has not been acknowledged.');
    const windows = (await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })).map(window => ({
      windowId: window.id, tabs: (window.tabs || []).map(tab => ({ tabId: tab.id, url: tab.url || '', title: tab.title || '', active: !!tab.active, ...(Number.isInteger(tab.openerTabId) ? { openerTabId: tab.openerTabId } : {}) }))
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
function budget(deadline, maximum = 8000) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw fault('OPERATION_TIMEOUT', 'Command deadline expired. An already-issued action may have occurred; no subsequent action will be dispatched.');
  return Math.min(maximum, remaining);
}

async function debuggerFor(tabId, deadline = Date.now() + 30000) {
  const existing = debuggers.get(tabId);
  if (existing) { await withTimeout(existing.ready, budget(deadline), 'OPERATION_TIMEOUT'); budget(deadline); return existing; }
  const state = { console: [], network: [], dialog: null, fileChoosers: [] };
  state.ready = (async () => {
    const attachTime=budget(deadline);await withTimeout(chrome.debugger.attach({ tabId }, '1.3'), attachTime);
    budget(deadline); await cdp(tabId, 'Runtime.enable', {}, 'OPERATION_TIMEOUT', budget(deadline));
    budget(deadline); await cdp(tabId, 'Network.enable', {}, 'OPERATION_TIMEOUT', budget(deadline));
    budget(deadline); await cdp(tabId, 'Page.enable', {}, 'OPERATION_TIMEOUT', budget(deadline));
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
  if (method === 'Page.fileChooserOpened') { state.fileChoosers.push({ ...params }); if (state.fileChoosers.length > 50) state.fileChoosers.shift(); }
  if (state.console.length > 300) state.console.splice(0, state.console.length - 300);
  if (state.network.length > 500) state.network.splice(0, state.network.length - 500);
});
chrome.debugger.onDetach.addListener(source => { debuggers.delete(source.tabId);captures.clear(source.tabId); });

async function frameContext(tabId, frameId, deadline) {
  await debuggerFor(tabId, deadline);
  budget(deadline);
  if (frameId === undefined || frameId === null) return undefined;
  if (typeof frameId !== 'string' || !frameId) throw fault('INVALID_FRAME', 'frameId must be an opaque CDP frame ID from browser_list_frames.');
  const tree = await cdp(tabId, 'Page.getFrameTree', {}, 'OPERATION_TIMEOUT', budget(deadline));
  const contains = node => node?.frame?.id === frameId || (node?.childFrames || []).some(contains);
  if (!contains(tree.frameTree)) throw fault('FRAME_NOT_FOUND', 'Frame does not belong to this owned page or has navigated away.');
  try {
    const world = await cdp(tabId, 'Page.createIsolatedWorld', { frameId, worldName: 'paired-browser-tools' }, 'OPERATION_TIMEOUT', budget(deadline));
    if (!Number.isInteger(world.executionContextId)) throw new Error('No execution context');
    return world.executionContextId;
  } catch (error) { if(error.code==='OPERATION_TIMEOUT')throw error;throw fault('FRAME_UNAVAILABLE', `Frame context could not be attached without changing targets: ${error.message}. Out-of-process frames may need separate target-session support.`); }
}

function context(windowId, tabId, deadline, connectionCheck) {
  const connected=()=>{if(connectionCheck&&!connectionCheck())throw fault('BRIDGE_DISCONNECTED','Original command channel disconnected. No subsequent action will run.');};
  const checked = async () => { connected();const ms=budget(deadline);const tab=await withTimeout(checkedTab(windowId,tabId),ms,'OPERATION_TIMEOUT');budget(deadline);connected();return tab; };
  const evaluate = async (expression, frameId) => {
    if (typeof expression !== 'string') throw fault('INVALID_ARGUMENT', 'JavaScript expression is required.');
    await checked();
    const contextId = await frameContext(tabId, frameId, deadline);
    await checked();
    const evaluation = await cdp(tabId, 'Runtime.evaluate', { expression: `(() => { if(Date.now()>=${deadline})throw new Error('Command deadline expired');const value = (${expression}); return typeof value === 'function' ? value() : value; })()`, awaitPromise: true, returnByValue: true, userGesture: false, ...(contextId === undefined ? {} : { contextId }) }, 'EVALUATION_TIMEOUT', budget(deadline,25000));
    await checked();
    if (evaluation.exceptionDetails) throw fault('EVALUATION_ERROR', evaluation.exceptionDetails.exception?.description || evaluation.exceptionDetails.text);
    return { value: evaluation.result?.value, type: evaluation.result?.type, unserializableValue: evaluation.result?.unserializableValue };
  };
  const runDOM = async (func, args, frameId) => {
    await checked();
    const executionContextId = await frameContext(tabId, frameId, deadline);
    await checked();
    let target;
    if (executionContextId !== undefined) target = { executionContextId };
    else {
      const global = await cdp(tabId, 'Runtime.evaluate', { expression: 'globalThis', returnByValue: false, userGesture: false }, 'OPERATION_TIMEOUT', budget(deadline));
      if (!global.result?.objectId) throw fault('SCRIPT_UNAVAILABLE', 'No main-frame context returned.');
      target = { objectId: global.result.objectId };
    }
    try {
      const values = Array.isArray(args) ? args : [args];
      const declaration=`function(...values){if(Date.now()>=${deadline})throw new Error('Command deadline expired');return (${func.toString()}).apply(this,values);}`;
      const response = await cdp(tabId, 'Runtime.callFunctionOn', { ...target, functionDeclaration: declaration, arguments: values.map(value => ({ value })), awaitPromise: true, returnByValue: true, userGesture: false }, 'SCRIPT_TIMEOUT', budget(deadline,25000));
      await checked();
      if (response.exceptionDetails) throw fault('DOM_ERROR', response.exceptionDetails.exception?.description || response.exceptionDetails.text);
      if (response.result?.value?.__error) throw fault(response.result.value.__error.code, response.result.value.__error.message);
      return response.result?.value;
    } finally { if (target.objectId) cdp(tabId, 'Runtime.releaseObject', { objectId: target.objectId }).catch(() => {}); }
  };
  const resolveNode = async (selector, frameId) => {
    if (typeof selector !== 'string' || !selector) throw fault('INVALID_ARGUMENT', 'A CSS selector is required.');
    await checked();
    const contextId = await frameContext(tabId, frameId, deadline);
    await checked();
    const evaluated = await cdp(tabId, 'Runtime.evaluate', { expression: `(() => { const nodes=document.querySelectorAll(${JSON.stringify(selector)}); if(nodes.length!==1)throw new Error('Selector must match exactly one element');return nodes[0]; })()`, returnByValue: false, userGesture: false, ...(contextId === undefined ? {} : { contextId }) }, 'OPERATION_TIMEOUT', budget(deadline));
    if (evaluated.exceptionDetails || !evaluated.result?.objectId) throw fault('INPUT_NOT_FOUND', 'Could not resolve exactly one file input in the selected frame.');
    try {
      const description = await cdp(tabId, 'DOM.describeNode', { objectId: evaluated.result.objectId }, 'OPERATION_TIMEOUT', budget(deadline));
      await checked();
      return description.node;
    } finally { cdp(tabId, 'Runtime.releaseObject', { objectId: evaluated.result.objectId }).catch(() => {}); }
  };
  const api = async (fn,...args) => { await checked();const ms=budget(deadline);const result=await withTimeout(fn(...args),ms,'OPERATION_TIMEOUT');await checked();return result; };
  const scopedChrome={tabs:{update:(...args)=>api(chrome.tabs.update.bind(chrome.tabs),...args),goBack:(...args)=>api(chrome.tabs.goBack.bind(chrome.tabs),...args),reload:(...args)=>api(chrome.tabs.reload.bind(chrome.tabs),...args)},downloads:{download:(...args)=>api(chrome.downloads.download.bind(chrome.downloads),...args),search:(...args)=>api(chrome.downloads.search.bind(chrome.downloads),...args)}};
  return { tabId, windowId, deadline, chrome:scopedChrome, checked, cdp: async (method, params = {}) => {
    if(method==='Runtime.releaseObject'||(method==='Page.setInterceptFileChooserDialog'&&params.enabled===false)){await checkedTab(windowId,tabId);return cdp(tabId,method,params);}
    await debuggerFor(tabId,deadline);await checked();const result=await cdp(tabId,method,params,'OPERATION_TIMEOUT',budget(deadline));await checked();return result;
  }, debuggerState: async()=>{const result=await debuggerFor(tabId,deadline);await checked();return result;}, runDOM, evaluate, resolveNode };
}

export async function dispatch(command) {
  const { operation, windowId, args = {} } = command;
  const deadline=Number.isFinite(command.deadline)?Math.min(command.deadline,Date.now()+30000):Date.now()+30000;
  const current=()=>{budget(deadline);if(command.connectionCheck&&!command.connectionCheck())throw fault('BRIDGE_DISCONNECTED','Original command channel disconnected.');};
  const ctx=tabId=>context(windowId,tabId,deadline,command.connectionCheck);
  current();
  if (operation === 'internal_inventory') { await inventory(); current(); return { ok: true }; }
  if (!Number.isInteger(windowId)) throw fault('INVALID_ARGUMENT', 'Explicit integer windowId is required.');
  const window = await withTimeout(chrome.windows.get(windowId),budget(deadline),'OPERATION_TIMEOUT');
  current();
  if (window.type !== 'normal') throw fault('ROUTE_STALE', 'Only normal browser windows are routed.');
  if (operation === 'internal_pairing_activate') {
    if (!Number.isInteger(args.tabId)) throw fault('INVALID_ARGUMENT', 'Explicit integer tabId is required.');
    const record = registrations.get(windowId);
    if (!record || record.tabId !== args.tabId) throw fault('REGISTRATION_NOT_FOUND', 'No matching pairing page is retained for this window.');
    let tab;
    try { tab = await withTimeout(chrome.tabs.get(record.tabId),budget(deadline),'OPERATION_TIMEOUT'); } catch { tab = undefined; }
    if (!tab || tab.windowId !== windowId || tab.url !== `${registrationUrl}?nonce=${record.nonce}`) throw fault('REGISTRATION_NOT_FOUND', 'The pairing page moved or is no longer current.');
    current();
    await withTimeout(chrome.tabs.update(record.tabId, { active: true }),budget(deadline),'OPERATION_TIMEOUT');
    chrome.runtime.sendMessage({ kind: 'registration.retry', tabId: record.tabId }).catch(() => {});
    return { activated: true, windowId, tabId: record.tabId };
  }
  if (operation === 'open') {
    if (!allowedUrl(args.url)) throw fault('URL_DENIED', 'Only HTTP(S), file, and about:blank URLs may be opened.');
    current(); const tab = await withTimeout(chrome.tabs.create({ windowId, url: args.url, active: args.background === false }),budget(deadline),'OPERATION_TIMEOUT');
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
  await ctx(tabId).checked();
  let result;
  if (operation === 'close') {
    budget(deadline);await withTimeout(chrome.tabs.remove(tabId),budget(deadline),'OPERATION_TIMEOUT');
    // Closed tabs cannot be checked afterward; a surviving ID is an uncertain result.
    let survivor;
    try { survivor = await chrome.tabs.get(tabId); } catch { /* Expected removal. */ }
    if (survivor) throw fault('ROUTE_STALE', 'Tab still exists after close.');
    await inventory();
    return { closed: true, tabId };
  }
  try {
    if (operation === 'activate') {
      current();await withTimeout(chrome.tabs.update(tabId, { active: true }),budget(deadline),'OPERATION_TIMEOUT');
      result = { active: true, tabId, windowFocused: false };
    } else if (INTERACTION_OPERATIONS.has(operation)) result = await dispatchInteraction(operation, args, ctx(tabId));
    else if (FORM_OPERATIONS.has(operation)) result = await dispatchForm(operation, args, ctx(tabId));
    else if (NAVIGATION_OPERATIONS.has(operation)) result = await dispatchNavigation(operation, args, ctx(tabId));
    else if (FILE_OPERATIONS.has(operation)) result = await dispatchFile(operation, args, ctx(tabId));
    else if (['snapshot', 'click', 'fill', 'select'].includes(operation)) {
      if (args.frameId) {
        result = await ctx(tabId).runDOM(domOperation, [operation, args], args.frameId);
      } else {
      budget(deadline);const frames = await withTimeout(chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: domOperation, args: [operation, {...args,deadline}] }), budget(deadline,10000));
      result = frames[0]?.result;
      if (result?.__error) throw fault(result.__error.code, result.__error.message);
      if (result === undefined) throw fault('SCRIPT_UNAVAILABLE', 'The page returned no script result.');
      }
    } else if (['evaluate', 'screenshot', 'console', 'network', 'dialog'].includes(operation)) {
      const state = await debuggerFor(tabId,deadline);
      await ctx(tabId).checked();
      if (operation === 'evaluate') {
        const expression = args.expression || args.function || args.code;
        if (args.frameId) result = await ctx(tabId).evaluate(expression, args.frameId);
        else {
        if (typeof expression !== 'string') throw fault('INVALID_ARGUMENT', 'JavaScript expression is required.');
        const evaluation = await cdp(tabId, 'Runtime.evaluate', {
          expression: `(() => { if(Date.now()>=${deadline})throw new Error('Command deadline expired');const value = (${expression}); return typeof value === 'function' ? value() : value; })()`,
          awaitPromise: true, returnByValue: true, userGesture: false
        },'EVALUATION_TIMEOUT',budget(deadline));
        if (evaluation.exceptionDetails) throw fault('EVALUATION_ERROR', evaluation.exceptionDetails.exception?.description || evaluation.exceptionDetails.text);
        result = { value: evaluation.result?.value, type: evaluation.result?.type,
          unserializableValue: evaluation.result?.unserializableValue };
        }
      } else if (operation === 'screenshot') {
        const captureCtx=ctx(tabId);
        result=await captures.capture(args,{
          ...captureCtx,window,
          sendCapture:params=>chrome.debugger.sendCommand({tabId},'Page.captureScreenshot',params),
          captureState:async()=>{
            await captureCtx.checked();
            const measured=await cdp(tabId,'Runtime.evaluate',{expression:'({pageVisibility:document.visibilityState,documentReady:document.readyState,pageHasFocus:document.hasFocus()})',returnByValue:true,userGesture:false},'CAPTURE_DIAGNOSTIC_FAILED',budget(deadline,1000));
            return measured.result?.value&&typeof measured.result.value==='object'?measured.result.value:{};
          },
          restoreCaptureFocus:async enabled=>{
            await withTimeout(checkedTab(windowId,tabId),500,'CAPTURE_RESTORE_FAILED');
            return cdp(tabId,'Emulation.setFocusEmulationEnabled',{enabled},'CAPTURE_RESTORE_FAILED',1500);
          }
        });
      } else if (operation === 'console') result = { messages: [...state.console], since: 'debugger attachment', bounded: 300 };
      else if (operation === 'network') result = { requests: [...state.network], since: 'debugger attachment', bounded: 500 };
      else {
        if (typeof args.accept !== 'boolean') result = { dialog: state.dialog };
        else {
          await cdp(tabId, 'Page.handleJavaScriptDialog', { accept: args.accept, promptText: args.promptText || '' },'OPERATION_TIMEOUT',budget(deadline));
          result = { handled: true };
        }
      }
    } else throw fault('UNKNOWN_OPERATION', `Unsupported operation: ${operation}`);
  } finally { await checkedTab(windowId, tabId); }
  return result;
}

const commandQueues=new Map();
async function handleCommand(command, connection) {
  if (!helloReady) return;
  let payload;
  try {
    const key=Number.isInteger(command.args?.tabId)?`tab:${command.args.tabId}`:`window:${command.windowId}`;
    const previous=commandQueues.get(key)||Promise.resolve();
    const task=previous.catch(()=>{}).then(()=>dispatch({...command,connectionCheck:()=>port===connection&&helloReady}));
    commandQueues.set(key,task);
    try {payload={result:await task};}finally{if(commandQueues.get(key)===task)commandQueues.delete(key);}
  }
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
  captures.clear(tabId);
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

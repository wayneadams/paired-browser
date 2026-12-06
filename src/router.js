import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail } from './errors.js';
import { PAGE_OPERATIONS, LEGACY_OPERATIONS, ACTIVE_INPUT_OPERATIONS } from './capabilities.js';
import { validateUploadFiles, validateDownloadFilename } from './file-policy.js';
import { claudeSessionTitle } from './claude-desktop.js';
const GUID_ZERO = '00000000-0000-0000-0000-000000000000';
const processIs = (w, name) => w.process?.toLowerCase() === name.toLowerCase();
const isHost = w => processIs(w, 'Code') || processIs(w, 'claude');
const identity = w => ({ hwnd: String(w.hwnd), pid: w.pid, startTime: w.startTime });
const sameIdentity = (w, expected) => String(w.hwnd) === expected.hwnd && w.pid === expected.pid && !!w.startTime && w.startTime === expected.startTime;
const eligible = w => w.className === 'Chrome_WidgetWin_1' && w.desktopHresult === 0 && w.desktopId && w.desktopId !== GUID_ZERO && !!w.title && !!w.startTime;
const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const describeWindow = w => ({ hwnd: String(w.hwnd), pid: w.pid, title: w.title, desktopId: w.desktopId, cloaked: !!w.cloaked, iconic: !!w.iconic });
const isRegistrationUrl = url => typeof url === 'string' && /^chrome-extension:\/\/[^/]+\/registration\.html\?nonce=/.test(url);
export function workspaceWindowMatches(window, workspace) {
  const base = path.win32.basename(workspace.replace(/[\\/]+$/, ''));
  return processIs(window, 'Code') && eligible(window) && new RegExp(`(?:^| - )${escapeRegex(base)} - Visual Studio Code(?:$| \\[)`).test(window.title);
}
export function validateUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { fail('INVALID_URL', 'A fully qualified URL is required.'); }
  if (!['http:', 'https:', 'file:'].includes(parsed.protocol)) fail('URL_NOT_ALLOWED', 'Only http, https, and file URLs are allowed.');
  return parsed.href;
}
export class Router {
  constructor({ discover, commandTimeout = 30000, launchEdge, autoLaunch = true, launchTimeout = 15000, pairingTimeout = 15000, edgeProfileDirectory } = {}) {
    this.discover = discover;
    this.commandTimeout = commandTimeout;
    this.launchEdge = launchEdge;
    this.autoLaunch = autoLaunch;
    this.launchTimeout = Math.min(30000, Math.max(1000, Number.isInteger(launchTimeout) ? launchTimeout : 15000));
    this.pairingTimeout = Math.min(60000, Math.max(1000, Number.isInteger(pairingTimeout) ? pairingTimeout : 15000));
    this.edgeProfileDirectory = edgeProfileDirectory;
    this.bridges = new Map();
    this.mappings = new Map();
    this.sessions = new Map();
    this.editors = new Map();
    this.leases = new Map();
    this.queues = new Map();
  }
  registerBridge(meta, dispatch, connection) {
    for (const key of ['bridgeId', 'profileId', 'epoch']) if (typeof meta[key] !== 'string' || !meta[key] || meta[key].length > 128) fail('INVALID_BRIDGE', `Missing or invalid ${key}.`);
    if (this.bridges.has(meta.bridgeId)) fail('BRIDGE_ALREADY_CONNECTED', 'Bridge identity is already connected. Use a fresh connection identity.');
    if (meta.capabilities !== undefined && (!Array.isArray(meta.capabilities) || meta.capabilities.length > 200 || meta.capabilities.some(c => typeof c !== 'string'))) fail('INVALID_BRIDGE', 'Invalid capability list.');
    const bridge = { bridgeId: meta.bridgeId, profileId: meta.profileId, epoch: meta.epoch, extensionVersion: meta.extensionVersion || '0.1.x', metadataVersion: meta.metadataVersion === 2 ? 2 : 1, capabilities: new Set(meta.capabilities || LEGACY_OPERATIONS), dispatch, connection, windows: [], inventoryAt: null };
    this.bridges.set(meta.bridgeId, bridge);
    return bridge;
  }
  disconnectBridge(bridgeId, connection) {
    const bridge = this.bridges.get(bridgeId);
    if (!bridge || bridge.connection !== connection) return;
    this.bridges.delete(bridgeId);
    for (const [key, mapping] of this.mappings) if (mapping.bridgeId === bridgeId) this.mappings.delete(key);
    // Existing sessions retain their old identities and fail closed, never adopt another connection.
  }
  bridge(meta) {
    const bridge = this.bridges.get(meta.bridgeId);
    if (!bridge || bridge.profileId !== meta.profileId || bridge.epoch !== meta.epoch) fail('BRIDGE_STALE', 'Bridge registration is missing or stale.');
    return bridge;
  }
  inventory(meta) {
    const bridge = this.bridge(meta);
    if (!Array.isArray(meta.windows) || meta.windows.length > 1000) fail('INVALID_INVENTORY', 'Expected bounded window inventory.');
    const windows = meta.windows.map(w => {
      if (!Number.isInteger(w.windowId) || !Array.isArray(w.tabs) || w.tabs.length > 10000 || w.tabs.some(t => !Number.isInteger(t.tabId))) fail('INVALID_INVENTORY', 'Invalid window or tab metadata.');
      return { windowId: w.windowId, tabs: w.tabs.map(t => ({ tabId: t.tabId, url: t.url, title: t.title, active: !!t.active, ...(Number.isInteger(t.openerTabId) ? { openerTabId: t.openerTabId } : {}) })) };
    });
    if (new Set(windows.map(w => w.windowId)).size !== windows.length) fail('INVALID_INVENTORY', 'Window IDs must be unique.');
    const tabIds = windows.flatMap(w => w.tabs.map(t => t.tabId));
    if (new Set(tabIds).size !== tabIds.length) fail('INVALID_INVENTORY', 'Tab IDs must be unique across the entire browser inventory.');
    bridge.windows = windows;
    bridge.inventoryAt = Date.now();
    for (const [key, mapping] of this.mappings) if (mapping.bridgeId === bridge.bridgeId && !windows.some(w => w.windowId === mapping.windowId)) this.mappings.delete(key);
  }
  async map(meta) {
    const bridge = this.bridge(meta);
    const hwnd = meta.native?.parentWindow;
    if (typeof hwnd !== 'string' || !/^[1-9][0-9]*$/.test(hwnd)) fail('NATIVE_WINDOW_UNAVAILABLE', 'The registration page has no native HWND. Activate the pairing page and retry.');
    if (!Number.isInteger(meta.windowId) || !Number.isInteger(meta.tabId) || typeof meta.nonce !== 'string' || meta.nonce.length < 16) fail('INVALID_MAPPING', 'Registration needs windowId, tabId, and a nonce.');
    const window = bridge.windows.find(w => w.windowId === meta.windowId);
    if (!window?.tabs.some(t => t.tabId === meta.tabId)) fail('INVENTORY_STALE', 'Registration tab is not in the current bridge inventory.');
    const candidates = (await this.discover()).filter(w => eligible(w) && processIs(w, 'msedge') && String(w.hwnd) === hwnd);
    if (candidates.length !== 1) fail('INVALID_NATIVE_WINDOW', 'Native caller is not a unique eligible Edge window.');
    if (this.bridges.get(bridge.bridgeId) !== bridge || !bridge.windows.find(w => w.windowId === meta.windowId)?.tabs.some(t => t.tabId === meta.tabId)) fail('BRIDGE_STALE', 'Bridge or registration tab changed during mapping.');
    const key = `${bridge.bridgeId}:${meta.windowId}`;
    const collision = [...this.mappings.values()].find(m => m.hwnd === hwnd && (m.bridgeId !== bridge.bridgeId || m.windowId !== meta.windowId));
    if (collision) fail('MAPPING_COLLISION', 'An Edge HWND is already mapped to another live profile/window.');
    const existing = this.mappings.get(key);
    if (existing && !sameIdentity(candidates[0], existing.identity)) fail('MAPPING_COLLISION', 'Browser window identity changed. Reconnect the extension bridge.');
    const mapping = { key, bridgeId: bridge.bridgeId, profileId: bridge.profileId, epoch: bridge.epoch, windowId: meta.windowId, hwnd, identity: identity(candidates[0]), registeredAt: Date.now() };
    this.mappings.set(key, mapping);
    return mapping;
  }
  async doctor() {
    return { version: 1, launch: { available: typeof this.launchEdge === 'function', automatic: this.autoLaunch, launchTimeoutMs: this.launchTimeout, pairingTimeoutMs: this.pairingTimeout, edgeProfileDirectory: this.edgeProfileDirectory || null }, windows: await this.discover(), editors: [...this.editors.values()], bridges: [...this.bridges.values()].map(b => ({ bridgeId: b.bridgeId, profileId: b.profileId, epoch: b.epoch, extensionVersion: b.extensionVersion, metadataVersion: b.metadataVersion, capabilities: [...b.capabilities], inventoryAt: b.inventoryAt, windows: b.windows })), mappings: [...this.mappings.values()], sessions: this.listSessions() };
  }
  workspaceKey(workspace) { return /^[a-zA-Z]:[\\/]/.test(workspace) ? path.win32.normalize(workspace).replace(/\\+$/, '').toLowerCase() : workspace; }
  async registerEditor(params) {
    if (typeof params.workspace !== 'string' || !params.workspace || typeof params.instanceId !== 'string' || !params.instanceId || typeof params.editorHwnd !== 'string') fail('INVALID_EDITOR_REGISTRATION', 'workspace, instanceId, and decimal editorHwnd are required.');
    const editors = (await this.discover()).filter(w => eligible(w) && processIs(w, 'Code') && String(w.hwnd) === params.editorHwnd);
    if (editors.length !== 1) fail('EDITOR_MISSING', 'Registration handle is not a unique eligible Code window.');
    const record = { instanceId: params.instanceId, workspace: params.workspace, workspaceKey: this.workspaceKey(params.workspace), identity: identity(editors[0]), registeredAt: Date.now() };
    this.editors.set(params.instanceId, record);
    return record;
  }
  async start(params) {
    if (typeof params.workspace !== 'string' || !params.workspace.trim()) fail('WORKSPACE_REQUIRED', 'Provide the host editor workspace path.');
    const windows = await this.discover();
    const editor = await this.selectEditor(params, windows);
    let candidates = this.mappingCandidates(params, editor, windows);
    let launched = null;

    if (candidates.length === 0) {
      const allowLaunch = params.launch !== false && params.launchIfMissing !== false && this.autoLaunch && typeof this.launchEdge === 'function';
      const edgeOnDesktop = windows.filter(w => eligible(w) && processIs(w, 'msedge') && w.desktopId === editor.desktopId);
      if (!allowLaunch) {
        fail('PAIR_MISSING', 'No unique registered Edge window shares this editor desktop. Load the extension and pair its registration page; select profileId/windowId if necessary. Automatic Edge launch is disabled or unavailable.', {
          candidates: [], edgeWindows: edgeOnDesktop.map(describeWindow), launchAvailable: false,
          edgeProfileDirectory: this.edgeProfileDirectory || null,
        });
      }
      if (edgeOnDesktop.length > 0) {
        fail('PAIR_MISSING', 'An Edge window already shares this editor desktop, but it is not registered with the Paired Browser extension. Activate its pairing page, reload the extension, or close that window and retry automatic launch.', {
          candidates: [], edgeWindows: edgeOnDesktop.map(describeWindow), launchAvailable: true, launched: false,
        });
      }
      launched = await this.queued(`launch:${editor.desktopId}`, async () => {
        const freshWindows = await this.discover();
        const freshEditor = freshWindows.find(w => eligible(w) && isHost(w) && sameIdentity(w, editor));
        if (!freshEditor) fail('ROUTE_STALE', 'The VS Code editor changed identity before Edge was launched.');
        if (freshEditor.desktopId !== editor.desktopId) fail('ROUTE_STALE', 'The VS Code editor moved to another desktop before Edge was launched.');
        const current = this.mappingCandidates(params, freshEditor, freshWindows);
        if (current.length > 1) fail('PAIR_AMBIGUOUS', 'Multiple registered Edge windows share this editor desktop. Select profileId/windowId instead of launching another window.', { candidates: current.map(m => ({ profileId: m.profileId, windowId: m.windowId, hwnd: m.hwnd })) });
        if (current.length === 1) return { mapping: current[0], launch: null };
        const alreadyThere = freshWindows.filter(w => eligible(w) && processIs(w, 'msedge') && w.desktopId === freshEditor.desktopId);
        if (alreadyThere.length) fail('PAIR_MISSING', 'An Edge window appeared on this editor desktop before launch. It is not registered with the Paired Browser extension.', { edgeWindows: alreadyThere.map(describeWindow), launched: false });
        const beforeWindowIds = this.inventoryKeys();
        const launch = await this.launchEdge({
          desktopId: freshEditor.desktopId,
          editorHwnd: String(freshEditor.hwnd),
          profileDirectory: params.edgeProfileDirectory || this.edgeProfileDirectory,
          timeoutMs: Number.isInteger(params.launchTimeoutMs) ? params.launchTimeoutMs : this.launchTimeout,
        });
        const mapping = await this.awaitLaunchedMapping(freshEditor, launch, beforeWindowIds, params);
        return { mapping, launch };
      });
      if (launched?.mapping) candidates = [launched.mapping];
      else {
        const after = await this.discover();
        candidates = this.mappingCandidates(params, editor, after);
      }
    }
    if (launched) {
      const after = await this.discover();
      const freshEditor = after.find(w => eligible(w) && isHost(w) && sameIdentity(w, editor));
      if (!freshEditor || freshEditor.desktopId !== editor.desktopId) fail('ROUTE_STALE', 'The VS Code editor changed or moved while Edge was being paired.');
      candidates = this.mappingCandidates(params, freshEditor, after);
    }
    if (candidates.length !== 1) fail(candidates.length ? 'PAIR_AMBIGUOUS' : 'PAIR_MISSING', 'No unique registered Edge window shares this editor desktop after launch. Load the extension and pair its registration page; select profileId/windowId if necessary.', { candidates: candidates.map(m => ({ profileId: m.profileId, windowId: m.windowId, hwnd: m.hwnd })) });
    const mapping = candidates[0];
    const session = {
      sessionId: randomUUID(), workspace: params.workspace,
      label: params.label || path.win32.basename(params.workspace), editorHwnd: String(editor.hwnd),
      editorIdentity: identity(editor), desktopId: editor.desktopId, profileId: mapping.profileId,
      windowId: mapping.windowId, bridgeId: mapping.bridgeId, epoch: mapping.epoch,
      edgeIdentity: mapping.identity, generation: randomUUID(), pages: new Map(), downloads: new Map(),
      currentPageId: null, claude: params.claude,
      ...(launched?.launch ? {
        launch: {
          hwnd: launched.launch.window.hwnd, windowId: mapping.windowId,
          profileDirectory: launched.launch.profileDirectory || null,
          url: launched.launch.url, launchedAt: new Date().toISOString(),
        },
      } : {}),
    };
    if (launched?.launch) this.adoptLaunchTab(session, launched.launch);
    this.sessions.set(session.sessionId, session);
    return this.publicSession(session);
  }
  async selectEditor(params, windows) {
    if (params.claude && !params.editorHwnd) return this.selectClaudeWindow(params.claude, windows);
    const registered = [...this.editors.values()].filter(e => e.workspaceKey === this.workspaceKey(params.workspace));
    const editors = windows.filter(w => processIs(w, 'Code') && eligible(w) && (params.editorHwnd ? String(w.hwnd) === String(params.editorHwnd) : registered.length ? registered.some(e => sameIdentity(w, e.identity)) : workspaceWindowMatches(w, params.workspace)));
    if (editors.length !== 1) fail(editors.length ? 'EDITOR_AMBIGUOUS' : 'EDITOR_MISSING', 'Could not select exactly one VS Code editor. Use doctor and pass editorHwnd explicitly.', { candidates: editors.map(w => ({ hwnd: w.hwnd, title: w.title })) });
    return editors[0];
  }
  // A popped-out session has a window named after it. Every other session is in the main window, named "Claude".
  async selectClaudeWindow(claude, windows) {
    const title = await claudeSessionTitle(claude);
    const open = windows.filter(w => processIs(w, 'claude') && eligible(w));
    const popout = open.filter(w => w.title === title);
    const matches = popout.length ? popout : open.filter(w => w.title === 'Claude');
    if (matches.length !== 1) fail(matches.length ? 'EDITOR_AMBIGUOUS' : 'EDITOR_MISSING', 'Could not select exactly one Claude desktop window for this session.', { sessionTitle: title, candidates: open.map(describeWindow) });
    return matches[0];
  }
  mappingCandidates(params, editor, windows) {
    return [...this.mappings.values()].filter(m => {
      const edge = windows.find(w => eligible(w) && processIs(w, 'msedge') && sameIdentity(w, m.identity));
      const bridge = this.bridges.get(m.bridgeId);
      return edge?.desktopId === editor.desktopId && bridge?.epoch === m.epoch && bridge.windows.some(w => w.windowId === m.windowId) && (!params.profileId || m.profileId === params.profileId) && (params.windowId === undefined || m.windowId === params.windowId);
    });
  }
  inventoryKeys() {
    const keys = new Set();
    for (const bridge of this.bridges.values()) for (const window of bridge.windows) keys.add(`${bridge.bridgeId}:${window.windowId}`);
    return keys;
  }
  async awaitLaunchedMapping(editor, launch, beforeWindowIds, params) {
    const launched = launch?.window;
    if (!launched || typeof launched.hwnd !== 'string') fail('EDGE_LAUNCH_FAILED', 'The launcher did not return a new Edge window identity.');
    const timeout = Math.min(60000, Math.max(1000, Number.isInteger(params.pairingTimeoutMs) ? params.pairingTimeoutMs : this.pairingTimeout));
    const deadline = Date.now() + timeout;
    let lastInventoryAt = 0, lastActivationAt = 0, lastInventory = null, lastError = null;
    while (Date.now() < deadline) {
      const matches = [...this.mappings.values()].filter(m => {
        const bridge = this.bridges.get(m.bridgeId);
        return bridge && bridge.epoch === m.epoch && sameIdentity(launched, m.identity) && bridge.windows.some(w => w.windowId === m.windowId);
      });
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) fail('PAIR_AMBIGUOUS', 'The launched Edge window produced multiple native mappings.', { candidates: matches.map(m => ({ profileId: m.profileId, windowId: m.windowId, hwnd: m.hwnd })) });

      // Ask a connected extension to refresh inventory. This command never activates or adopts a user tab.
      if (Date.now() - lastInventoryAt > 1000) {
        lastInventoryAt = Date.now();
        for (const bridge of this.bridges.values()) {
          if (!bridge.capabilities.has('internal_inventory')) continue;
          try { await bridge.dispatch(0, 'internal_inventory', {}); } catch (error) { lastError = error.message; }
        }
      }
      lastInventory = this.findLaunchedWindow(launch, beforeWindowIds);
      if (lastInventory && Date.now() - lastActivationAt > 2000) {
        lastActivationAt = Date.now();
        const bridge = this.bridges.get(lastInventory.bridgeId);
        const registration = lastInventory.tabs.find(t => isRegistrationUrl(t.url));
        if (bridge?.capabilities.has('internal_pairing_activate') && registration) {
          try { await bridge.dispatch(lastInventory.windowId, 'internal_pairing_activate', { tabId: registration.tabId }); } catch (error) { lastError = error.message; }
        }
      }
      const native = (await this.discover().catch(() => [])).find(w => eligible(w) && processIs(w, 'msedge') && sameIdentity(w, launched));
      if (!native) fail('EDGE_WINDOW_CLOSED', 'The launched Edge window closed before the extension registered it.', { launched: describeWindow(launched), ...(lastError ? { lastError } : {}) });
      if (native.desktopId !== editor.desktopId) fail('EDGE_DESKTOP_MISMATCH', 'The launched Edge window left the VS Code desktop before pairing. No window will be moved automatically.', { launched: describeWindow(launched), desktopId: native.desktopId });
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    fail('PAIR_LAUNCH_TIMEOUT', 'Edge was launched but the extension did not finish pairing before the timeout.', {
      launched: describeWindow(launched), extensionBridgeConnected: this.bridges.size > 0,
      extensionSupportsPairing: [...this.bridges.values()].some(b => b.capabilities.has('internal_pairing_activate')),
      newWindowVisibleToExtension: !!lastInventory,
      newWindows: [...this.bridges.values()].flatMap(b => b.windows.filter(w => !beforeWindowIds.has(`${b.bridgeId}:${w.windowId}`)).map(w => ({ bridgeId: b.bridgeId, windowId: w.windowId, tabs: w.tabs.map(t => ({ tabId: t.tabId, url: t.url, active: t.active })) }))),
      hint: 'Confirm the Paired Browser Bridge extension is loaded in the launched Edge profile. Set PAIRED_BROWSER_EDGE_PROFILE_DIRECTORY or --edge-profile if the extension lives in a non-default profile.',
      ...(lastError ? { lastError } : {}),
    });
  }
  findLaunchedWindow(launch, beforeWindowIds) {
    const fresh = [];
    for (const bridge of this.bridges.values()) for (const window of bridge.windows) if (!beforeWindowIds.has(`${bridge.bridgeId}:${window.windowId}`)) fresh.push({ bridgeId: bridge.bridgeId, ...window });
    if (fresh.length === 0) return null;
    const scored = fresh.map(window => ({
      window,
      score: (window.tabs.some(t => t.url === launch.url) ? 2 : 0) + (window.tabs.some(t => isRegistrationUrl(t.url)) ? 4 : 0),
    })).sort((a, b) => b.score - a.score);
    if (scored[0].score === 0) return null;
    if (scored.length > 1 && scored[0].score === scored[1].score) return null;
    return scored[0].window;
  }
  adoptLaunchTab(session, launch) {
    const bridge = this.bridges.get(session.bridgeId);
    const window = bridge?.windows.find(w => w.windowId === session.windowId);
    const tab = window?.tabs.find(t => t.url === launch.url) || window?.tabs.find(t => t.url === 'about:blank' && t.active);
    if (!tab || this.leases.has(this.leaseKey(session, tab.tabId))) return;
    const page = { pageId: randomUUID(), tabId: tab.tabId, url: tab.url, title: tab.title || '', pinned: false, borrowed: false, launch: true };
    session.pages.set(page.pageId, page);
    session.currentPageId = page.pageId;
    this.leases.set(this.leaseKey(session, tab.tabId), session.sessionId);
  }
  publicSession(session) { const { pages, downloads, editorIdentity, edgeIdentity, claude, ...publicFields } = session; return { ...publicFields, pageCount: pages.size, downloadCount: downloads.size }; }
  listSessions() { return [...this.sessions.values()].map(s => this.publicSession(s)); }
  session(id) { const s = this.sessions.get(id); if (!s) fail('SESSION_MISSING', 'Unknown session handle.'); return s; }
  async verify(session) {
    const bridge = this.bridges.get(session.bridgeId);
    if (!bridge || bridge.epoch !== session.epoch || bridge.profileId !== session.profileId) fail('ROUTE_STALE', 'The original extension connection is gone. Create a new session; tabs are not automatically adopted.');
    const mapping = this.mappings.get(`${session.bridgeId}:${session.windowId}`);
    if (!mapping || mapping.hwnd !== session.edgeIdentity.hwnd) fail('ROUTE_STALE', 'The original Edge mapping is no longer valid.');
    const windows = await this.discover();
    // Claude sessions can pop out into another window, so look the window up again instead of holding on to the first one.
    const editor = session.claude ? await this.selectClaudeWindow(session.claude, windows) : windows.find(w => eligible(w) && isHost(w) && sameIdentity(w, session.editorIdentity));
    const edge = windows.find(w => eligible(w) && processIs(w, 'msedge') && sameIdentity(w, session.edgeIdentity));
    if (!editor || !edge || editor.desktopId !== session.desktopId || edge.desktopId !== session.desktopId) fail('ROUTE_STALE', 'Editor or Edge identity/desktop changed. No window will be moved automatically.');
    if (this.bridges.get(session.bridgeId) !== bridge || this.mappings.get(`${session.bridgeId}:${session.windowId}`) !== mapping || !bridge.windows.some(w => w.windowId === session.windowId)) fail('ROUTE_STALE', 'Bridge mapping or window inventory changed during route validation.');
    return bridge;
  }
  async dispatch(session, operation, args) {
    const bridge = await this.verify(session);
    if (!bridge.capabilities.has(operation)) fail('EXTENSION_RELOAD_REQUIRED', `Connected extension does not advertise ${operation}. Reload the updated unpacked extension before using this capability.`);
    const result = await bridge.dispatch(session.windowId, operation, args);
    try { await this.verify(session); } catch (error) {
      fail('ROUTE_CHANGED_DURING_OPERATION', 'Route changed while an operation was in flight. Its effect may have occurred; do not blindly repeat it.', { cause: error.code, result });
    }
    return result;
  }
  async tabs(session) {
    const result = await this.dispatch(session, 'tabs', {});
    if (!result || !Array.isArray(result.tabs)) fail('INVALID_BRIDGE_RESULT', 'Extension did not return tab metadata.');
    return result.tabs;
  }
  page(session, pageId) {
    const page = session.pages.get(pageId || session.currentPageId);
    if (!page) fail('PAGE_MISSING', 'No owned page selected for this session.');
    return page;
  }
  publicPage(session, page) { return { ...page, sessionId: session.sessionId, windowId: session.windowId, profileId: session.profileId, generation: session.generation }; }
  leaseKey(session, tabId) { return `${session.bridgeId}:${tabId}`; }
  forgetPage(session, page) {
    session.pages.delete(page.pageId);
    if (this.leases.get(this.leaseKey(session, page.tabId)) === session.sessionId) this.leases.delete(this.leaseKey(session, page.tabId));
    if (session.currentPageId === page.pageId) session.currentPageId = [...session.pages.keys()].at(-1) || null;
  }
  async queued(key, fn) {
    const previous = this.queues.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    this.queues.set(key, next);
    try { return await next; } finally { if (this.queues.get(key) === next) this.queues.delete(key); }
  }
  async request(method, params = {}) {
    if (method === 'doctor') return this.doctor();
    if (method === 'editor.register') return this.registerEditor(params);
    if (method === 'editor.unregister') { return { removed: this.editors.delete(params.instanceId) }; }
    if (method === 'session.start') return this.start(params);
    if (method === 'session.list') return { sessions: this.listSessions() };
    if (typeof params.sessionId !== 'string') fail('SESSION_REQUIRED', 'Provide a sessionId.');
    return this.queued(`session:${params.sessionId}`, async () => {
      const session = this.session(params.sessionId);
      if (method === 'session.end') {
        if (params.cleanup !== false) {
          for (const page of [...session.pages.values()]) {
            if (page.borrowed || page.pinned) continue;
            const tabs = await this.tabs(session);
            if (tabs.some(t => t.tabId === page.tabId && t.windowId === session.windowId)) await this.dispatch(session, 'close', { tabId: page.tabId, authorization: { sessionId: session.sessionId, pageId: page.pageId, tabId: page.tabId } });
            else if (tabs.some(t => t.tabId === page.tabId)) fail('PAGE_MOVED', 'Owned page moved outside its routed window. It was not closed.');
            this.forgetPage(session, page);
          }
        }
        const retained = [...session.pages.values()].map(p => this.publicPage(session, p));
        for (const page of [...session.pages.values()]) this.forgetPage(session, page);
        this.sessions.delete(session.sessionId);
        return { sessionId: session.sessionId, ended: true, retained };
      }
      if (method === 'page.open') {
        const url = validateUrl(params.url);
        const create = async () => this.dispatch(session, 'open', { url, background: params.background !== false });
        const result = params.background === false ? await this.queued(`window:${session.bridgeId}:${session.windowId}`, create) : await create();
        if (!Number.isInteger(result?.tabId) || result.windowId !== session.windowId) fail('INVALID_BRIDGE_RESULT', 'New tab did not belong to the routed window.');
        if (this.leases.has(this.leaseKey(session, result.tabId))) fail('TAB_LEASED', 'Extension returned an already-leased tab as a newly created page. Existing ownership was preserved.');
        const page = { pageId: randomUUID(), tabId: result.tabId, url: result.url || url, title: result.title || '', pinned: false, borrowed: false };
        session.pages.set(page.pageId, page); session.currentPageId = page.pageId;
        this.leases.set(this.leaseKey(session, page.tabId), session.sessionId);
        return this.publicPage(session, page);
      }
      if (method === 'page.list') {
        const tabs = await this.tabs(session);
        return { pages: [...session.pages.values()].map(p => {
          const tab = tabs.find(t => t.tabId === p.tabId && t.windowId === session.windowId);
          if (tab) { p.url = tab.url || p.url; p.title = tab.title || ''; }
          return this.publicPage(session, { ...p, present: !!tab, active: !!tab?.active });
        }) };
      }
      if (method === 'page.adopt') {
        if (!Number.isInteger(params.tabId)) fail('TAB_REQUIRED', 'Explicit tabId required for borrowing a user tab.');
        const tab = (await this.tabs(session)).find(t => t.tabId === params.tabId && t.windowId === session.windowId);
        if (!tab) fail('TAB_OUT_OF_SCOPE', 'Tab is not in this session window.');
        const lease = this.leases.get(this.leaseKey(session, tab.tabId));
        if (lease) fail('TAB_LEASED', 'Tab is already owned or borrowed by a live session.');
        const page = { pageId: randomUUID(), tabId: tab.tabId, url: tab.url, title: tab.title, pinned: false, borrowed: true };
        session.pages.set(page.pageId, page); session.currentPageId = page.pageId; this.leases.set(this.leaseKey(session, page.tabId), session.sessionId);
        return this.publicPage(session, page);
      }
      if (method === 'page.new_tab') {
        if ((await this.verify(session)).metadataVersion < 2) fail('EXTENSION_RELOAD_REQUIRED', 'Popup ownership requires updated opener metadata. Reload the updated unpacked extension.');
        const source = this.page(session, params.pageId);
        const tabs = await this.tabs(session);
        if (!tabs.some(t => t.tabId === source.tabId && t.windowId === session.windowId)) fail('PAGE_MOVED_OR_CLOSED', 'Source page is not in its routed window.');
        const candidates = tabs.filter(t => t.windowId === session.windowId && t.openerTabId === source.tabId && !this.leases.has(this.leaseKey(session, t.tabId)) && (params.tabId === undefined || params.tabId === t.tabId));
        if (candidates.length !== 1) fail(candidates.length ? 'NEW_TAB_AMBIGUOUS' : 'NEW_TAB_MISSING', 'No unique unleased popup has this owned source page as its opener. Tabs in other windows are never adopted.', { candidates: candidates.map(t => ({ tabId: t.tabId, url: t.url, title: t.title })) });
        const tab = candidates[0];
        if (tab.url !== 'about:blank') validateUrl(tab.url);
        const page = { pageId: randomUUID(), tabId: tab.tabId, url: tab.url, title: tab.title || '', pinned: false, borrowed: !!source.borrowed, openerPageId: source.pageId };
        session.pages.set(page.pageId, page); session.currentPageId = page.pageId; this.leases.set(this.leaseKey(session, page.tabId), session.sessionId);
        return this.publicPage(session, page);
      }
      const operation = method.startsWith('page.') ? method.slice(5) : '';
      if (!PAGE_OPERATIONS.has(operation) && !['pin', 'switch'].includes(operation)) fail('UNKNOWN_METHOD', `Unknown method: ${method}`);
      const page = this.page(session, params.pageId);
      const tab = (await this.tabs(session)).find(t => t.tabId === page.tabId);
      if (!tab || tab.windowId !== session.windowId) fail('PAGE_MOVED_OR_CLOSED', 'Page is no longer present in its routed window. It will not be moved or replaced.');
      page.url = tab.url || page.url; page.title = tab.title || '';
      if (operation === 'pin') { page.pinned = params.pinned !== false; return this.publicPage(session, page); }
      if (operation === 'switch') {
        if (params.activate === true) await this.queued(`window:${session.bridgeId}:${session.windowId}`, () => this.dispatch(session, 'activate', { tabId: page.tabId, authorization: { sessionId: session.sessionId, pageId: page.pageId, tabId: page.tabId } }));
        session.currentPageId = page.pageId;
        return { page: this.publicPage(session, page), activeTabRequested: params.activate === true };
      }
      if (operation === 'close' && page.borrowed) { this.forgetPage(session, page); return { released: true, borrowed: true, tabId: page.tabId }; }
      const { sessionId, pageId, ...args } = params;
      const authorization = { sessionId: session.sessionId, pageId: page.pageId, tabId: page.tabId, borrowed: page.borrowed };
      if (['upload_file', 'drop_file'].includes(operation)) { args.files = await validateUploadFiles(params.files, session.workspace); authorization.uploadValidated = true; }
      if (operation === 'navigate') args.url = validateUrl(params.url);
      if (operation === 'download') { args.url = validateUrl(params.url); if (!/^https?:/.test(args.url)) fail('URL_NOT_ALLOWED', 'Downloads accept only HTTP(S) URLs.'); args.filename = validateDownloadFilename(params.filename); }
      if (operation === 'download_status') {
        const record = session.downloads.get(params.downloadId);
        if (!record) fail('DOWNLOAD_NOT_OWNED', 'Unknown session-owned download handle.');
        args.downloadId = record.browserDownloadId;
      }
      const perform = async () => {
        if (params.activate === true && operation !== 'activate') await this.dispatch(session, 'activate', { tabId: page.tabId, authorization });
        return this.dispatch(session, operation, { ...args, tabId: page.tabId, authorization });
      };
      const result = operation === 'activate' || ACTIVE_INPUT_OPERATIONS.has(operation) || params.activate === true || (operation === 'scroll' && (params.deltaY !== undefined || params.deltaX !== undefined)) ? await this.queued(`window:${session.bridgeId}:${session.windowId}`, perform) : await perform();
      if (operation === 'close') this.forgetPage(session, page);
      if (operation === 'download') {
        if (!Number.isInteger(result?.downloadId)) fail('INVALID_BRIDGE_RESULT', 'Extension did not return a download identifier.');
        if ([...this.sessions.values()].some(s => s.bridgeId === session.bridgeId && [...s.downloads.values()].some(d => d.browserDownloadId === result.downloadId))) fail('DOWNLOAD_COLLISION', 'Extension returned a download already owned by a session.');
        const record = { downloadId: randomUUID(), browserDownloadId: result.downloadId, pageId: page.pageId, url: args.url };
        session.downloads.set(record.downloadId, record);
        return { page: this.publicPage(session, page), result: { ...result, downloadId: record.downloadId } };
      }
      if (['download_status', 'downloads'].includes(operation)) {
        if (!Array.isArray(result?.downloads)) fail('INVALID_BRIDGE_RESULT', 'Extension did not return download metadata.');
        const owned = new Map([...session.downloads.values()].map(d => [d.browserDownloadId, d]));
        return { page: this.publicPage(session, page), result: { downloads: result.downloads.filter(d => owned.has(d.downloadId)).map(d => ({ ...d, downloadId: owned.get(d.downloadId).downloadId })) } };
      }
      return { page: this.publicPage(session, page), result };
    });
  }
}

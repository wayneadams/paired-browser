import test from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/router.js';
import { BrowserError } from '../src/errors.js';
import { win } from './fixtures.js';

const DESKTOP = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';
const WORKSPACE = 'C:\\projects\\workspace';
const meta = {
  version: 1, bridgeId: 'bridge-launch', profileId: 'profile-launch', epoch: 'epoch-launch',
  capabilities: ['open', 'tabs', 'close', 'internal_inventory', 'internal_pairing_activate'],
};
const registrationUrl = `chrome-extension://${'a'.repeat(32)}/registration.html?nonce=launch-nonce-1234567890`;

function pairWindow(edge, router, calls, windowId = 30, registrationTab = 3002, launchTab = 3001) {
  const tabs = [
    { tabId: launchTab, windowId, url: 'about:blank', title: 'about:blank', active: true },
    { tabId: registrationTab, windowId, url: registrationUrl, title: 'Pairing', active: false },
  ];
  router.inventory({ ...meta, windows: [{ windowId, tabs: tabs.map(({ windowId: _, ...tab }) => tab) }] });
  return router.map({ ...meta, windowId, tabId: registrationTab, nonce: 'launch-nonce-1234567890', native: { parentWindow: edge.hwnd } });
}

async function fixture({ pair = true, pairingTimeout = 1000 } = {}) {
  const native = [
    win(1, 'Code', DESKTOP, 'workspace - Visual Studio Code'),
    win(4, 'msedge', OTHER, 'Other desktop Edge'),
  ];
  const calls = [];
  const launchCalls = [];
  const tabs = [];
  let nextTab = 500;
  const dispatch = async (windowId, operation, args) => {
    calls.push({ windowId, operation, args });
    if (operation === 'internal_inventory') return { ok: true };
    if (operation === 'internal_pairing_activate') return { activated: true, windowId, tabId: args.tabId };
    if (operation === 'tabs') return { tabs: tabs.filter(t => t.windowId === windowId).map(({ windowId: _, ...t }) => t) };
    if (operation === 'open') {
      const tab = { tabId: nextTab++, windowId, url: args.url, title: 'Owned' };
      tabs.push(tab); return { ...tab };
    }
    if (operation === 'close') { const i = tabs.findIndex(t => t.tabId === args.tabId); if (i >= 0) tabs.splice(i, 1); return { closed: true }; }
    return { ok: true };
  };
  let router;
  const launchEdge = async params => {
    launchCalls.push(params);
    const edge = win(200, 'msedge', params.desktopId, 'about:blank - Personal - Microsoft Edge');
    native.push(edge);
    if (pair) await pairWindow(edge, router, calls);
    return { ok: true, launched: true, window: edge, url: 'about:blank', profileDirectory: null, desktopMatched: true };
  };
  router = new Router({ discover: async () => structuredClone(native), launchEdge, pairingTimeout });
  router.registerBridge(meta, dispatch, {});
  router.inventory({ ...meta, windows: [] });
  return { native, router, calls, launchCalls, tabs };
}

test('session.start launches one Edge window on the editor desktop and adopts its blank tab', async () => {
  const f = await fixture();
  const session = await f.router.start({ workspace: WORKSPACE });
  assert.equal(f.launchCalls.length, 1);
  assert.equal(f.launchCalls[0].desktopId, DESKTOP);
  assert.equal(f.launchCalls[0].editorHwnd, '1');
  assert.equal(session.launch.url, 'about:blank');
  assert.equal(session.launch.windowId, 30);
  const listed = await f.router.request('page.list', { sessionId: session.sessionId });
  assert.equal(listed.pages.length, 1);
  assert.equal(listed.pages[0].tabId, 3001);
  assert.equal(listed.pages[0].launch, true);
  assert.equal(f.calls.filter(c => c.operation === 'internal_pairing_activate').length, 0, 'auto-pairing did not need explicit activation');
});

test('concurrent starts share one launch and the second session reuses the new mapping', async () => {
  const f = await fixture();
  const [a, b] = await Promise.all([
    f.router.start({ workspace: WORKSPACE }),
    f.router.start({ workspace: WORKSPACE }),
  ]);
  assert.equal(f.launchCalls.length, 1);
  assert.equal(a.windowId, b.windowId);
  assert.equal(a.sessionId === b.sessionId, false);
});

test('launch:false and an existing unpaired Edge window never create a duplicate', async () => {
  const f = await fixture();
  await assert.rejects(f.router.start({ workspace: WORKSPACE, launch: false }), error => error.code === 'PAIR_MISSING' && error.details.launchAvailable === false);
  assert.equal(f.launchCalls.length, 0);
  f.native.push(win(201, 'msedge', DESKTOP, 'Existing user Edge'));
  await assert.rejects(f.router.start({ workspace: WORKSPACE }), error => {
    assert.equal(error.code, 'PAIR_MISSING');
    assert.equal(error.details.edgeWindows.length, 1);
    assert.equal(error.details.launched, false);
    return true;
  });
  assert.equal(f.launchCalls.length, 0);
});

test('pairing activation is attempted for the launched window when auto-pairing is slow', async () => {
  const f = await fixture({ pair: false, pairingTimeout: 4000 });
  f.router.launchEdge = async params => {
    f.launchCalls.push(params);
    const edge = win(200, 'msedge', params.desktopId, 'about:blank - Personal - Microsoft Edge');
    f.native.push(edge);
    // Expose the new window and its pairing tab, but do not register a mapping yet.
    f.router.inventory({ ...meta, windows: [{ windowId: 30, tabs: [
      { tabId: 3001, windowId: 30, url: 'about:blank', title: 'about:blank', active: true },
      { tabId: 3002, windowId: 30, url: registrationUrl, title: 'Pairing', active: false },
    ] }] });
    setTimeout(() => { pairWindow(edge, f.router, f.calls).catch(() => {}); }, 2400);
    return { ok: true, launched: true, window: edge, url: 'about:blank', profileDirectory: null, desktopMatched: true };
  };
  const session = await f.router.start({ workspace: WORKSPACE });
  assert.equal(session.windowId, 30);
  assert.ok(f.calls.some(c => c.operation === 'internal_pairing_activate' && c.args.tabId === 3002));
});

test('pairing timeout reports diagnostics and creates no session', async () => {
  const f = await fixture({ pair: false, pairingTimeout: 500 });
  await assert.rejects(f.router.start({ workspace: WORKSPACE }), error => {
    assert.equal(error.code, 'PAIR_LAUNCH_TIMEOUT');
    assert.equal(error.details.launched.hwnd, '200');
    assert.equal(error.details.extensionBridgeConnected, true);
    return true;
  });
  assert.equal(f.router.sessions.size, 0);
});

test('launcher failures propagate and never create a session', async () => {
  const f = await fixture();
  f.router.launchEdge = async () => { throw new BrowserError('EDITOR_DESKTOP_NOT_ACTIVE', 'Switch desktop and retry.'); };
  await assert.rejects(f.router.start({ workspace: WORKSPACE }), { code: 'EDITOR_DESKTOP_NOT_ACTIVE' });
  assert.equal(f.router.sessions.size, 0);
});

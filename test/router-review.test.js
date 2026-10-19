import test from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/router.js';

const DESKTOP = '11111111-1111-1111-1111-111111111111';
const OTHER_DESKTOP = '22222222-2222-2222-2222-222222222222';
const WORKSPACE = 'C:\\projects\\paired-browser';
const meta = { bridgeId: 'bridge-a', profileId: 'profile-a', epoch: 'epoch-a' };
const nativeWindow = (hwnd, process, title, extra = {}) => ({
  hwnd, process, title, pid: Number(hwnd), startTime: '2026-10-09T12:00:00.000Z',
  className: 'Chrome_WidgetWin_1', desktopId: DESKTOP, desktopHresult: 0,
  cloaked: true, iconic: false, ...extra,
});
const codeWindow = (hwnd = '100', extra = {}) => nativeWindow(hwnd, 'Code', 'paired-browser - Visual Studio Code', extra);
const edgeWindow = (hwnd = '200', extra = {}) => nativeWindow(hwnd, 'msedge', 'Edge', extra);
const errorCode = code => error => { assert.equal(error.code, code); return true; };

async function fixture() {
  const f = { windows: [codeWindow(), edgeWindow()], calls: [], tabs: [{ tabId: 7, windowId: 10, url: 'https://user.test/', title: 'User tab' }], nextTab: 100, discoverHook: null, commandHook: null };
  f.router = new Router({ discover: async () => {
    const windows = structuredClone(f.windows);
    if (f.discoverHook) await f.discoverHook();
    return windows;
  } });
  f.dispatch = async (windowId, operation, args) => {
    f.calls.push({ windowId, operation, args });
    const override = await f.commandHook?.(windowId, operation, args);
    if (override !== undefined) return override;
    if (operation === 'tabs') return { tabs: structuredClone(f.tabs) };
    if (operation === 'open') {
      const tab = { tabId: f.nextTab++, windowId, url: args.url, title: 'Owned' };
      f.tabs.push(tab);
      return { ...tab };
    }
    if (operation === 'close') f.tabs = f.tabs.filter(t => t.tabId !== args.tabId);
    return { ok: true };
  };
  f.connection = {};
  f.router.registerBridge(meta, f.dispatch, f.connection);
  f.inventory = (windows = [{ windowId: 10, tabs: f.tabs.filter(t => t.windowId === 10) }], identity = meta) => f.router.inventory({ ...identity, windows });
  f.inventory();
  f.map = (identity = meta, windowId = 10, tabId = 7, hwnd = '200') => f.router.map({ ...identity, windowId, tabId, nonce: 'review-nonce-1234567890', native: { parentWindow: hwnd } });
  await f.map();
  f.start = params => f.router.request('session.start', { workspace: WORKSPACE, ...params });
  f.session = await f.start();
  f.request = (method, params = {}, session = f.session) => f.router.request(method, { sessionId: session.sessionId, ...params });
  f.open = (session = f.session) => f.request('page.open', { url: 'https://owned.test/' }, session);
  return f;
}

test('review: duplicate workspace titles and duplicate basenames fail closed', async () => {
  const f = await fixture();
  f.windows.push(codeWindow('101'));
  await assert.rejects(f.start(), errorCode('EDITOR_AMBIGUOUS'));
  await assert.rejects(f.start({ workspace: 'D:\\elsewhere\\paired-browser' }), errorCode('EDITOR_AMBIGUOUS'));
  const explicit = await f.start({ editorHwnd: '101' });
  assert.equal(explicit.editorHwnd, '101');
  assert.equal(f.calls.length, 0);
});

test('review: title matching is exact and escapes workspace regular expression characters', async () => {
  const f = await fixture();
  f.windows[0].title = 'x - paired-browser-extra - Visual Studio Code';
  await assert.rejects(f.start(), errorCode('EDITOR_MISSING'));
  f.windows[0].title = 'file.js - a[b] - Visual Studio Code [Administrator]';
  assert.equal((await f.start({ workspace: 'C:\\projects\\a[b]' })).editorHwnd, '100');
});

test('review: multiple same-desktop windows require explicit window selection', async () => {
  const f = await fixture();
  f.windows.push(edgeWindow('201'));
  f.inventory([{ windowId: 10, tabs: [{ tabId: 7 }] }, { windowId: 11, tabs: [{ tabId: 8 }] }]);
  await f.map(meta, 11, 8, '201');
  await assert.rejects(f.start(), errorCode('PAIR_AMBIGUOUS'));
  assert.equal((await f.start({ windowId: 11 })).windowId, 11);
  await assert.rejects(f.start({ windowId: 99 }), errorCode('PAIR_MISSING'));
});

test('review: multiple same-desktop profiles require explicit profile selection', async () => {
  const f = await fixture();
  const other = { bridgeId: 'bridge-b', profileId: 'profile-b', epoch: 'epoch-b' };
  f.windows.push(edgeWindow('201'));
  f.router.registerBridge(other, f.dispatch, {});
  f.inventory([{ windowId: 10, tabs: [{ tabId: 8 }] }], other);
  await f.map(other, 10, 8, '201');
  await assert.rejects(f.start(), errorCode('PAIR_AMBIGUOUS'));
  assert.equal((await f.start({ profileId: other.profileId })).profileId, other.profileId);
});

test('review: mapping never aliases one HWND to another profile or window', async () => {
  const f = await fixture();
  f.inventory([{ windowId: 10, tabs: [{ tabId: 7 }] }, { windowId: 11, tabs: [{ tabId: 8 }] }]);
  await assert.rejects(f.map(meta, 11, 8), errorCode('MAPPING_COLLISION'));
  await assert.rejects(f.map(meta, 10, 7, '0'), errorCode('NATIVE_WINDOW_UNAVAILABLE'));
  await assert.rejects(f.map(meta, 10, 88), errorCode('INVENTORY_STALE'));
});

for (const subject of ['editor', 'edge']) {
  for (const [field, value] of [['pid', 999], ['startTime', '2026-10-09T13:00:00.000Z'], ['desktopId', OTHER_DESKTOP], ['startTime', null]]) {
    test(`review: ${subject} ${field}=${value} invalidates existing session without dispatch`, async () => {
      const f = await fixture();
      f.windows[subject === 'editor' ? 0 : 1][field] = value;
      await assert.rejects(f.open(), errorCode('ROUTE_STALE'));
      assert.equal(f.calls.length, 0);
    });
  }
}

test('review: ineligible native windows never pair, including null GUID and failed COM result', async () => {
  for (const extra of [{ desktopId: '00000000-0000-0000-0000-000000000000' }, { desktopHresult: -1 }, { className: 'Other' }, { title: '' }]) {
    const f = await fixture();
    Object.assign(f.windows[1], extra);
    await assert.rejects(f.start(), errorCode('PAIR_MISSING'));
  }
});

test('review: large decimal HWND remains an opaque string', async () => {
  const f = await fixture();
  f.router.disconnectBridge(meta.bridgeId, f.connection);
  f.windows[1].hwnd = '900719925474099312345';
  f.router.registerBridge(meta, f.dispatch, f.connection);
  f.inventory();
  await f.map(meta, 10, 7, f.windows[1].hwnd);
  const session = await f.start();
  assert.equal(f.router.session(session.sessionId).edgeIdentity.hwnd, f.windows[1].hwnd);
});

test('review: disconnect/reconnect with fresh identity never borrows old session tabs', async () => {
  const f = await fixture();
  await f.open();
  f.router.disconnectBridge(meta.bridgeId, {});
  assert.equal(f.router.bridges.size, 1, 'unrelated connection cannot disconnect bridge');
  f.router.disconnectBridge(meta.bridgeId, f.connection);
  const fresh = { ...meta, bridgeId: 'bridge-new', epoch: 'epoch-new' };
  f.router.registerBridge(fresh, f.dispatch, {});
  f.inventory(undefined, fresh);
  await f.map(fresh);
  f.calls.length = 0;
  await assert.rejects(f.request('page.snapshot'), errorCode('ROUTE_STALE'));
  assert.equal(f.calls.length, 0);
  const session = await f.start();
  assert.deepEqual((await f.request('page.list', {}, session)).pages, []);
});

test('review: moved owned tabs cannot be mutated or closed during cleanup', async () => {
  const f = await fixture();
  const page = await f.open();
  f.tabs.find(t => t.tabId === page.tabId).windowId = 11;
  await assert.rejects(f.request('page.click', { pageId: page.pageId }), errorCode('PAGE_MOVED_OR_CLOSED'));
  await assert.rejects(f.request('session.end'), errorCode('PAGE_MOVED'));
  assert.equal(f.calls.filter(c => ['click', 'close'].includes(c.operation)).length, 0);
  assert.equal(f.router.sessions.size, 1);
});

test('review: owned handles cannot be used by another session or bypassed by caller tabId', async () => {
  const f = await fixture();
  const page = await f.open();
  const second = await f.start();
  await assert.rejects(f.request('page.click', { pageId: page.pageId }, second), errorCode('PAGE_MISSING'));
  await f.request('page.click', { pageId: page.pageId, tabId: 7, authorization: { tabId: 7 } });
  const call = f.calls.find(c => c.operation === 'click');
  assert.equal(call.args.tabId, page.tabId);
  assert.equal(call.args.authorization.tabId, page.tabId);
  assert.equal(call.args.authorization.sessionId, f.session.sessionId);
});

test('review: borrowed tab leases are exclusive and release never closes user tab', async () => {
  const f = await fixture();
  const second = await f.start();
  const borrowed = await f.request('page.adopt', { tabId: 7 });
  await assert.rejects(f.request('page.adopt', { tabId: 7 }, second), errorCode('TAB_LEASED'));
  assert.equal((await f.request('page.close', { pageId: borrowed.pageId })).released, true);
  await f.request('page.adopt', { tabId: 7 }, second);
  await f.request('session.end', {}, second);
  assert.equal(f.calls.filter(c => c.operation === 'close').length, 0);
  assert.equal(f.router.leases.size, 0);
});

test('review: session cleanup closes only nonpinned owned tabs and releases every lease', async () => {
  const f = await fixture();
  const normal = await f.open();
  const pinned = await f.open();
  await f.request('page.pin', { pageId: pinned.pageId });
  const borrowed = await f.request('page.adopt', { tabId: 7 });
  const ended = await f.request('session.end');
  assert.deepEqual(f.calls.filter(c => c.operation === 'close').map(c => c.args.tabId), [normal.tabId]);
  assert.deepEqual(ended.retained.map(p => p.pageId).sort(), [pinned.pageId, borrowed.pageId].sort());
  assert.equal(f.router.leases.size, 0);
  assert.equal(f.router.sessions.size, 0);
  assert.equal(f.router.queues.size, 0);
  await assert.rejects(f.request('page.list'), errorCode('SESSION_MISSING'));
});

test('review: cleanup=false retains tabs but removes session and leases', async () => {
  const f = await fixture();
  const page = await f.open();
  const ended = await f.request('session.end', { cleanup: false });
  assert.equal(ended.retained[0].pageId, page.pageId);
  assert.equal(f.router.leases.size, 0);
  assert.equal(f.calls.filter(c => c.operation === 'close').length, 0);
});

test('review: concurrent same-session opens are serialized and rejected work does not poison queue', async () => {
  const f = await fixture();
  let active = 0;
  let peak = 0;
  f.commandHook = async (_, operation) => {
    if (operation !== 'open') return;
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
  };
  await Promise.all([f.open(), f.open(), f.open()]);
  assert.equal(peak, 1);
  await assert.rejects(f.request('page.open', { url: 'chrome://settings' }), errorCode('URL_NOT_ALLOWED'));
  await f.open();
  assert.equal(f.router.queues.size, 0);
});

test('review: concurrent adoption across sessions grants exactly one exclusive lease', async () => {
  const f = await fixture();
  const second = await f.start();
  const results = await Promise.allSettled([f.request('page.adopt', { tabId: 7 }), f.request('page.adopt', { tabId: 7 }, second)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'TAB_LEASED');
});

test('review: same-window activation is serialized across sessions', async () => {
  const f = await fixture();
  await f.open();
  const second = await f.start();
  await f.open(second);
  let active = 0;
  let peak = 0;
  f.commandHook = async (_, operation) => {
    if (operation !== 'activate') return;
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
  };
  await Promise.all([f.request('page.activate'), f.request('page.activate', {}, second)]);
  assert.equal(peak, 1);
});

test('review: late desktop change reports uncertain mutation and never retries', async () => {
  const f = await fixture();
  await f.open();
  f.commandHook = (_, operation) => { if (operation === 'click') f.windows[1].desktopId = OTHER_DESKTOP; };
  await assert.rejects(f.request('page.click'), error => {
    assert.equal(error.code, 'ROUTE_CHANGED_DURING_OPERATION');
    assert.equal(error.details.cause, 'ROUTE_STALE');
    return true;
  });
  assert.equal(f.calls.filter(c => c.operation === 'click').length, 1);
});

for (const code of ['EXTENSION_TIMEOUT', 'BRIDGE_DISCONNECTED']) {
  test(`review: ${code} mutation errors are not automatically retried`, async () => {
    const f = await fixture();
    await f.open();
    f.commandHook = (_, operation) => {
      if (operation === 'fill') throw Object.assign(new Error('Outcome unknown'), { code });
    };
    await assert.rejects(f.request('page.fill'), errorCode(code));
    assert.equal(f.calls.filter(c => c.operation === 'fill').length, 1);
    assert.equal(f.router.queues.size, 0);
  });
}

test('review: disconnect while mutation is in flight reports uncertainty without reconnect fallback', async () => {
  const f = await fixture();
  await f.open();
  f.commandHook = (_, operation) => { if (operation === 'click') f.router.disconnectBridge(meta.bridgeId, f.connection); };
  await assert.rejects(f.request('page.click'), errorCode('ROUTE_CHANGED_DURING_OPERATION'));
  assert.equal(f.calls.filter(c => c.operation === 'click').length, 1);
});

test('review: duplicate tab IDs in inventory are rejected before routing', async () => {
  const f = await fixture();
  assert.throws(() => f.inventory([{ windowId: 10, tabs: [{ tabId: 7 }] }, { windowId: 11, tabs: [{ tabId: 7 }] }]), errorCode('INVALID_INVENTORY'));
});

test('review: open cannot steal an existing session lease when bridge returns duplicate tabId', async () => {
  const f = await fixture();
  const page = await f.open();
  const second = await f.start();
  f.commandHook = (windowId, operation) => operation === 'open' ? { tabId: page.tabId, windowId, url: 'https://owned.test/' } : undefined;
  await assert.rejects(f.open(second), error => {
    assert.ok(['TAB_LEASED', 'INVALID_BRIDGE_RESULT'].includes(error.code));
    return true;
  });
  assert.equal(f.router.leases.get(f.router.leaseKey(f.router.session(f.session.sessionId), page.tabId)), f.session.sessionId);
});

test('review: mapping removed during awaited discovery prevents dispatch', async () => {
  const f = await fixture();
  let changed = false;
  f.discoverHook = () => {
    if (!changed) { changed = true; f.inventory([]); }
  };
  await assert.rejects(f.open());
  assert.equal(f.calls.length, 0, 'invalidated route must not dispatch even if postflight detects it');
});

test('review: mapping removed after mutation reports uncertain route rather than success', async () => {
  const f = await fixture();
  await f.open();
  f.commandHook = (_, operation) => { if (operation === 'click') f.inventory([]); };
  await assert.rejects(f.request('page.click'), errorCode('ROUTE_CHANGED_DURING_OPERATION'));
  assert.equal(f.calls.filter(c => c.operation === 'click').length, 1);
});

test('review: registration rejects bridge disconnect during native discovery', async () => {
  const f = await fixture();
  f.discoverHook = () => f.router.disconnectBridge(meta.bridgeId, f.connection);
  await assert.rejects(f.map(), errorCode('BRIDGE_STALE'));
  assert.equal(f.router.mappings.size, 0);
});

test('review: registration tab moved during discovery cannot establish a mapping', async () => {
  const f = await fixture();
  f.discoverHook = () => f.inventory([{ windowId: 10, tabs: [] }, { windowId: 11, tabs: [{ tabId: 7 }] }]);
  await assert.rejects(f.map(), errorCode('BRIDGE_STALE'));
});

test('review: invalid open result from another window creates no page or lease', async () => {
  const f = await fixture();
  f.commandHook = (_, operation) => operation === 'open' ? { tabId: 900, windowId: 11 } : undefined;
  await assert.rejects(f.open(), errorCode('INVALID_BRIDGE_RESULT'));
  assert.equal(f.router.session(f.session.sessionId).pages.size, 0);
  assert.equal(f.router.leases.size, 0);
  assert.equal(f.calls.filter(c => c.operation === 'open').length, 1);
});

test('review: concurrent end then open cannot resurrect an ended session', async () => {
  const f = await fixture();
  await f.open();
  const results = await Promise.allSettled([f.request('session.end'), f.open()]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[1].reason.code, 'SESSION_MISSING');
  assert.equal(f.calls.filter(c => c.operation === 'open').length, 1);
  assert.equal(f.router.leases.size, 0);
  assert.equal(f.router.queues.size, 0);
});

test('review: concurrent open then end cleans up newly created tab', async () => {
  const f = await fixture();
  const [page, ended] = await Promise.all([f.open(), f.request('session.end')]);
  assert.equal(ended.ended, true);
  assert.deepEqual(f.calls.filter(c => c.operation === 'close').map(c => c.args.tabId), [page.tabId]);
  assert.equal(f.router.leases.size, 0);
});

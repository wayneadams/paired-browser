import { Router } from '../src/router.js';
export function win(hwnd, process, desktopId, title) {
  return { hwnd: String(hwnd), process, pid: Number(hwnd) + 1000, startTime: '2026-10-09T00:00:00.000Z', desktopId, title, className: 'Chrome_WidgetWin_1', desktopHresult: 0, cloaked: 0, iconic: false, rect: { left: 0, top: 0, right: 1500, bottom: 1000 } };
}
export async function fixture() {
  const native = [win(1, 'Code', 'desktop-a', 'file.js - workspace-a - Visual Studio Code [Administrator]'), win(2, 'msedge', 'desktop-a', 'Edge A'), win(3, 'Code', 'desktop-b', 'workspace-b - Visual Studio Code'), win(4, 'msedge', 'desktop-b', 'Edge B'), win(5, 'msedge', 'desktop-c', 'Last focused Edge C')];
  const router = new Router({ discover: async () => structuredClone(native) });
  const meta = { version: 1, bridgeId: 'bridge-one', profileId: 'profile-one', epoch: 'epoch-one' };
  const tabs = [{ tabId: 10, windowId: 20, url: 'https://user.example/', title: 'User A' }, { tabId: 11, windowId: 40, url: 'https://user.example/', title: 'User B' }, { tabId: 12, windowId: 50, url: 'https://user.example/', title: 'User C' }];
  let tabId = 100;
  const calls = [];
  const connection = {};
  const dispatch = async (windowId, operation, args) => {
    calls.push({ windowId, operation, args: structuredClone(args) });
    if (operation === 'tabs') return { tabs: structuredClone(tabs.filter(t => t.windowId === windowId)) };
    if (operation === 'open') { const tab = { tabId: tabId++, windowId, url: args.url, title: 'Owned page' }; tabs.push(tab); return structuredClone(tab); }
    if (operation === 'close') { const i = tabs.findIndex(t => t.tabId === args.tabId); if (i >= 0) tabs.splice(i, 1); return { closed: true }; }
    return { ok: true, operation };
  };
  router.registerBridge(meta, dispatch, connection);
  function inventory() { router.inventory({ ...meta, windows: [20, 40, 50].map(windowId => ({ windowId, tabs: tabs.filter(t => t.windowId === windowId) })) }); }
  inventory();
  await router.map({ ...meta, windowId: 20, tabId: 10, nonce: '1234567890123456', native: { parentWindow: '2' } });
  await router.map({ ...meta, windowId: 40, tabId: 11, nonce: '1234567890123456', native: { parentWindow: '4' } });
  await router.map({ ...meta, windowId: 50, tabId: 12, nonce: '1234567890123456', native: { parentWindow: '5' } });
  const startA = () => router.start({ workspace: 'C:\\projects\\workspace-a' });
  const startB = () => router.start({ workspace: 'C:\\projects\\workspace-b' });
  return { native, router, meta, tabs, calls, connection, dispatch, inventory, startA, startB };
}

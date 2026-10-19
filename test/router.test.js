import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, win } from './fixtures.js';
import { Router, validateUrl, workspaceWindowMatches } from '../src/router.js';
test('100 interleaved opens stay in two desktop-paired windows and never last-focused C', async () => {
  const f = await fixture();
  const a = await f.startA(), b = await f.startB();
  for (let i = 0; i < 100; i++) {
    const session = i % 2 ? a : b;
    const opened = await f.router.request('page.open', { sessionId: session.sessionId, url: `https://example.com/${i}` });
    assert.equal(opened.windowId, session.windowId);
    const snapshot = await f.router.request('page.snapshot', { sessionId: session.sessionId, pageId: opened.pageId });
    assert.equal(snapshot.page.windowId, session.windowId);
  }
  assert.equal(f.tabs.filter(t => t.windowId === 20).length, 51);
  assert.equal(f.tabs.filter(t => t.windowId === 40).length, 51);
  assert.equal(f.tabs.filter(t => t.windowId === 50).length, 1);
  assert.equal(f.calls.some(c => c.operation === 'open' && c.windowId === 50), false);
  assert.ok(f.calls.filter(c => c.operation === 'open').every(c => c.args.background === true));
});
test('route movement aborts before mutation', async () => {
  const f = await fixture(); const s = await f.startA();
  f.native.find(w => w.hwnd === '2').desktopId = 'desktop-b';
  await assert.rejects(f.router.request('page.open', { sessionId: s.sessionId, url: 'https://example.com/' }), { code: 'ROUTE_STALE' });
  assert.equal(f.calls.length, 0);
});
test('late movement reports unknown operation outcome without retry', async () => {
  const f = await fixture(); const s = await f.startA();
  const bridge = f.router.bridges.get(f.meta.bridgeId);
  let count = 0;
  bridge.dispatch = async (...args) => { count++; const result = await f.dispatch(...args); f.native.find(w => w.hwnd === '2').desktopId = 'desktop-z'; return result; };
  await assert.rejects(f.router.request('page.open', { sessionId: s.sessionId, url: 'https://example.com/' }), { code: 'ROUTE_CHANGED_DURING_OPERATION' });
  assert.equal(count, 1);
});
test('owned cleanup leaves pinned, borrowed, and unrelated tabs intact', async () => {
  const f = await fixture(); const s = await f.startA();
  const owned = await f.router.request('page.open', { sessionId: s.sessionId, url: 'https://example.com/transient' });
  const pinned = await f.router.request('page.open', { sessionId: s.sessionId, url: 'https://example.com/brief' });
  await f.router.request('page.pin', { sessionId: s.sessionId, pageId: pinned.pageId });
  const borrowed = await f.router.request('page.adopt', { sessionId: s.sessionId, tabId: 10 });
  const end = await f.router.request('session.end', { sessionId: s.sessionId });
  assert.deepEqual(end.retained.map(p => p.pageId).sort(), [pinned.pageId, borrowed.pageId].sort());
  assert.equal(f.tabs.some(t => t.tabId === owned.tabId), false);
  assert.equal(f.tabs.some(t => t.tabId === pinned.tabId), true);
  assert.equal(f.tabs.some(t => t.tabId === 10), true);
  assert.equal(f.tabs.some(t => t.tabId === 11), true);
  assert.ok(f.calls.filter(c => c.operation === 'close').every(c => c.args.authorization.sessionId === s.sessionId));
});
test('borrowed tab has exclusive lease; release does not close it', async () => {
  const f = await fixture(); const a = await f.startA(), b = await f.startA();
  const borrowed = await f.router.request('page.adopt', { sessionId: a.sessionId, tabId: 10 });
  await assert.rejects(f.router.request('page.adopt', { sessionId: b.sessionId, tabId: 10 }), { code: 'TAB_LEASED' });
  const released = await f.router.request('page.close', { sessionId: a.sessionId, pageId: borrowed.pageId });
  assert.equal(released.borrowed, true); assert.equal(f.tabs.some(t => t.tabId === 10), true);
  await f.router.request('page.adopt', { sessionId: b.sessionId, tabId: 10 });
});
test('session cannot act on another session page', async () => {
  const f = await fixture(); const a = await f.startA(), b = await f.startA();
  const page = await f.router.request('page.open', { sessionId: a.sessionId, url: 'https://example.com/' });
  await assert.rejects(f.router.request('page.click', { sessionId: b.sessionId, pageId: page.pageId, selector: 'button' }), { code: 'PAGE_MISSING' });
});
test('window titles are exact escaped basename bootstrap, never foreground selection', () => {
  const w = win(1, 'Code', 'a', 'index.js - a+b - Visual Studio Code [Administrator]');
  assert.equal(workspaceWindowMatches(w, 'C:\\projects\\a+b'), true);
  assert.equal(workspaceWindowMatches(w, 'C:\\projects\\a.b'), false);
  assert.equal(workspaceWindowMatches(w, 'C:\\projects\\a+b-extra'), false);
});
test('unregistered Edge HWND cannot be supplied as editor', async () => {
  const f = await fixture();
  await assert.rejects(f.router.start({ workspace: 'C:\\workspace-a', editorHwnd: '2' }), { code: 'EDITOR_MISSING' });
});
test('invalid/internal protocols are rejected', () => {
  for (const url of ['javascript:alert(1)', 'edge://settings', 'chrome-extension://abc/x', 'not a URL']) assert.throws(() => validateUrl(url));
  assert.equal(validateUrl('https://example.com'), 'https://example.com/');
  assert.equal(validateUrl('file:///C:/workspace/doc.html'), 'file:///C:/workspace/doc.html');
});
test('no registered mapping produces actionable error', async () => {
  const r = new Router({ discover: async () => [win(1, 'Code', 'a', 'workspace - Visual Studio Code'), win(2, 'msedge', 'a', 'Edge')] });
  await assert.rejects(r.start({ workspace: 'C:\\workspace' }), { code: 'PAIR_MISSING' });
});

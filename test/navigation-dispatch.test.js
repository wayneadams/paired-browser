import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { dispatchNavigation, NAVIGATION_OPERATIONS } from '../extension/navigation.mjs';

function context(overrides = {}) {
  const calls = [];
  const tab = { id: 17, windowId: 4, url: 'https://example.com/', title: 'Example' };
  const ctx = {
    tabId: 17, windowId: 4, calls,
    checked: async () => { calls.push(['checked']); return tab; },
    chrome: { tabs: {
      update: async (...args) => { calls.push(['update', ...args]); tab.url = args[1].url; },
      goBack: async (...args) => calls.push(['back', ...args]),
      reload: async (...args) => calls.push(['reload', ...args])
    } },
    cdp: async (method, params) => {
      calls.push([method, params]);
      if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [{ url: 'https://previous.test/' }, { url: tab.url }] };
      return { frameTree: { frame: { id: 'main', url: tab.url }, childFrames: [
        { frame: { id: 'child', url: 'https://other.test/', name: 'child-name' }, childFrames: [
          { frame: { id: 'nested', url: 'https://nested.test/' } }
        ] }
      ] } };
    },
    evaluate: async (expression, id) => { calls.push(['evaluate', expression, id]); return { value: `${id}:title`, type: 'string' }; },
    runDOM: async () => ({ matched: false }),
    debuggerState: async () => ({ network: [] }),
    ...overrides
  };
  return ctx;
}

test('exports the eight exact navigation operations', () => {
  assert.deepEqual([...NAVIGATION_OPERATIONS], ['navigate', 'back', 'reload', 'frames', 'frame_evaluate', 'wait', 'wait_network', 'extract_list']);
});

test('URL guard refuses internal, executable, relative and malformed URLs before side effects', async () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'edge://settings', 'chrome://settings',
    'chrome-extension://id/page', 'about:blank', '/relative', '', null]) {
    const ctx = context();
    await assert.rejects(dispatchNavigation('navigate', { url }, ctx), { code: 'URL_DENIED' });
    assert.deepEqual(ctx.calls, []);
  }
});

test('navigation uses explicit tab ID and only URL update; HTTP, HTTPS and file accepted', async () => {
  for (const url of ['http://example.com/', 'https://example.com/', 'file:///C:/test.html']) {
    const ctx = context();
    const result = await dispatchNavigation('navigate', { url }, ctx);
    assert.equal(result.tabId, 17);
    assert.deepEqual(ctx.calls.find(call => call[0] === 'update'), ['update', 17, { url }]);
    assert.equal(ctx.calls.at(-1)[0], 'checked');
  }
});

test('ownership failure prevents mutation and postflight movement reports uncertainty without replay', async () => {
  const stale = () => { throw Object.assign(new Error('moved'), { code: 'ROUTE_STALE' }); };
  const ctx = context({ checked: stale });
  await assert.rejects(dispatchNavigation('reload', {}, ctx), { code: 'ROUTE_STALE' });
  assert.equal(ctx.calls.length, 0);
  const moved = context();
  let checks = 0;
  moved.checked = async () => { if (++checks >= 2) return stale(); return { id: 17, windowId: 4 }; };
  await assert.rejects(dispatchNavigation('navigate', { url: 'https://new.test/' }, moved), { code: 'ROUTE_STALE' });
  assert.equal(moved.calls.filter(call => call[0] === 'update').length, 1);
});

test('back validates history target URL, and reload refuses internal current URL', async () => {
  const denied = context({ cdp: async () => ({ currentIndex: 1, entries: [{ url: 'javascript:alert(1)' }] }) });
  await assert.rejects(dispatchNavigation('back', {}, denied), { code: 'URL_DENIED' });
  assert.equal(denied.calls.some(call => call[0] === 'back'), false);
  const noHistory = context({ cdp: async () => ({ currentIndex: 0, entries: [] }) });
  await assert.rejects(dispatchNavigation('back', {}, noHistory), { code: 'NO_HISTORY' });
  const internal = context({ checked: async () => ({ url: 'edge://settings' }) });
  await assert.rejects(dispatchNavigation('reload', {}, internal), { code: 'URL_DENIED' });
  const ctx = context();
  await dispatchNavigation('back', {}, ctx);
  await dispatchNavigation('reload', {}, ctx);
  assert.deepEqual(ctx.calls.find(call => call[0] === 'back'), ['back', 17]);
  assert.deepEqual(ctx.calls.find(call => call[0] === 'reload'), ['reload', 17]);
});

test('frame enumeration recursively uses CDP IDs, URLs, parent IDs and per-frame evaluated titles', async () => {
  const ctx = context();
  const { frames } = await dispatchNavigation('frames', {}, ctx);
  assert.deepEqual(frames.map(frame => [frame.frameId, frame.parentId, frame.title]), [
    ['main', null, 'main:title'], ['child', 'main', 'child:title'], ['nested', 'child', 'nested:title']
  ]);
  assert.equal(frames[2].url, 'https://nested.test/');
  assert.equal(ctx.calls.filter(call => call[0] === 'evaluate').length, 3);
});

test('frame evaluation rejects numeric or foreign frames and preserves optional main context', async () => {
  for (const frameId of [9, '', 'foreign']) {
    const ctx = context();
    await assert.rejects(dispatchNavigation('frame_evaluate', { expression: 'document.title', frameId }, ctx),
      { code: frameId === 'foreign' ? 'FRAME_NOT_OWNED' : 'INVALID_ARGUMENT' });
    assert.equal(ctx.calls.some(call => call[0] === 'evaluate'), false);
  }
  const ctx = context();
  await dispatchNavigation('frame_evaluate', { expression: '2 + 2', frameId: 'nested' }, ctx);
  await dispatchNavigation('frame_evaluate', { expression: '2 + 2' }, ctx);
  assert.deepEqual(ctx.calls.filter(call => call[0] === 'evaluate').map(call => call[2]), ['nested', undefined]);
});

test('wait refuses endless sleep or excessive timeout and polls with route verification', async () => {
  await assert.rejects(dispatchNavigation('wait', { timeout: 20001, selector: 'p' }, context()), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(dispatchNavigation('wait', { timeout: 20 }, context()), { code: 'INVALID_ARGUMENT' });
  const ctx = context();
  await assert.rejects(dispatchNavigation('wait', { selector: 'p', timeout: 12 }, ctx), { code: 'WAIT_TIMEOUT' });
  assert.ok(ctx.calls.filter(call => call[0] === 'checked').length >= 4);
  const hung = context({ runDOM: async () => new Promise(() => {}) });
  await assert.rejects(dispatchNavigation('wait', { text: 'ready', timeout: 12 }, hung), { code: 'WAIT_TIMEOUT' });
});

test('wait route changes stop polling immediately', async () => {
  let samples = 0, checks = 0;
  const ctx = context({ runDOM: async () => { samples++; return { matched: false }; }, checked: async () => {
    if (++checks >= 3) throw Object.assign(new Error('moved'), { code: 'ROUTE_STALE' });
    return { id: 17, windowId: 4 };
  } });
  await assert.rejects(dispatchNavigation('wait', { selector: 'p', timeout: 500 }, ctx), { code: 'ROUTE_STALE' });
  assert.equal(samples, 1);
});

test('wait budget includes initial route checks and ephemeral debugger attachment', async () => {
  const never = async () => new Promise(() => {});
  await assert.rejects(dispatchNavigation('wait', { selector: 'p', timeout: 12 }, context({ checked: never })), { code: 'WAIT_TIMEOUT' });
  await assert.rejects(dispatchNavigation('wait_network', { timeout: 12 }, context({ debuggerState: never })), { code: 'WAIT_TIMEOUT' });
});

test('serialized wait condition combines selector, text, visibility and readiness', async () => {
  const element = { textContent: 'ready now', getClientRects: () => [{}] };
  const sandbox = { document: { readyState: 'complete', querySelectorAll: () => [element] },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) };
  const ctx = context({ runDOM: async (fn, args) => vm.runInNewContext(`(${fn.toString()})(args)`, { ...sandbox, args }) });
  const result = await dispatchNavigation('wait', { selector: 'p', text: 'ready', visible: true, readyState: 'complete' }, ctx);
  assert.equal(result.satisfied, true);
  assert.equal(result.readyState, 'complete');
});

test('network waits match existing metadata but never invent bodies or historic events', async () => {
  const state = { network: [
    { event: 'request', requestId: 'a', url: 'https://api.test/items', timestamp: 5 },
    { event: 'response', requestId: 'a', url: 'https://api.test/items', status: 200, timestamp: 6, body: 'must not expose' }
  ] };
  const ctx = context({ debuggerState: async () => state });
  const result = await dispatchNavigation('wait_network', { urlPattern: '/items', timeout: 12 }, ctx);
  assert.equal(result.matchedFrom, 'existing');
  assert.equal(result.event.status, 200);
  assert.equal('body' in result.event, false);
  assert.match(result.observation, /no pre-attachment history or response bodies/);
  await assert.rejects(dispatchNavigation('wait_network', { urlPattern: '/items', since: 'wait', timeout: 12 }, ctx), { code: 'WAIT_TIMEOUT' });
  await assert.rejects(dispatchNavigation('wait_network', { since: 7, timeout: 12 }, ctx), { code: 'WAIT_TIMEOUT' });
});

test('network since-wait handles buffer eviction, failed URL correlation and unknown event refusal', async () => {
  const state = { network: [{ event: 'request', requestId: 'a', url: 'https://api.test/items', timestamp: 1 }] };
  let checks = 0;
  const ctx = context({ debuggerState: async () => state, checked: async () => {
    if (++checks === 3) state.network.splice(0, 1, { event: 'request', requestId: 'b', url: 'https://api.test/items', timestamp: 2 },
      { event: 'failed', requestId: 'b', error: 'blocked' });
    return { id: 17, windowId: 4 };
  } });
  const result = await dispatchNavigation('wait_network', { event: 'failed', since: 'wait', urlPattern: '/items' }, ctx);
  assert.equal(result.matchedFrom, 'wait');
  assert.equal(result.event.url, 'https://api.test/items');
  assert.equal(result.event.error, 'blocked');
  await assert.rejects(dispatchNavigation('wait_network', { event: 'made-up' }, context()), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(dispatchNavigation('wait_network', { urlPattern: '/never', timeout: 12 }, context()), { code: 'WAIT_TIMEOUT' });
});

function virtualDOM({ total = 12, duplicateText = false, stableKeys = true, boundary = true, delayedRender = false } = {}) {
  let top = 0, render = 0, renderTop = 0;
  const container = { clientHeight: 30, scrollHeight: Math.max(30, total * 10), parentElement: null };
  Object.defineProperty(container, 'scrollTop', { get: () => top, set: value => {
    top = value;
    render++;
    if (delayedRender) setTimeout(() => { renderTop = value; }, 5);
    else renderTop = value;
  } });
  const rows = () => Array.from({ length: Math.min(3, total - Math.floor(renderTop / 10)) }, (_, index) => {
    const position = Math.floor(renderTop / 10) + index;
    return { parentElement: container, innerText: duplicateText ? 'same' : `row ${position}`, id: '',
      getAttribute: name => stableKeys && name === 'data-row-key' ? String(position) : null };
  });
  const page = { clientHeight: 30, scrollHeight: 30, scrollTop: 0 };
  const document = { querySelectorAll: rows, querySelector: selector => selector === '#list' ? container : null,
    scrollingElement: boundary ? page : { clientHeight: 0, scrollHeight: 30, scrollTop: 0 } };
  const runDOM = async (fn, args) => vm.runInNewContext(`(${fn.toString()})(args)`, {
    args, document, getComputedStyle: () => ({ overflowY: 'auto' }),
    setTimeout: fn => setTimeout(fn, delayedRender ? 10 : 0), clearTimeout
  });
  return { runDOM, container, getRender: () => render };
}

test('virtualized list traverses nearest overflow container and serializes a self-contained async DOM step', async () => {
  const dom = virtualDOM();
  const result = await dispatchNavigation('extract_list', { selector: '.row', scrollStep: 20 }, context({ runDOM: dom.runDOM }));
  assert.deepEqual(result.rows, Array.from({ length: 12 }, (_, index) => `row ${index}`));
  assert.equal(result.reachedEnd, true);
  assert.equal(result.truncated, false);
  assert.equal(result.truncationReason, null);
  assert.equal(result.synthetic, true);
  assert.ok(dom.getRender() > 3);
  assert.equal(dom.container.scrollTop, 90);
});

test('stable row keys retain repeated text while fallback deduplicates text', async () => {
  const keyed = virtualDOM({ total: 5, duplicateText: true });
  const result = await dispatchNavigation('extract_list', { selector: '.row', container: '#list', scrollStep: 10 }, context({ runDOM: keyed.runDOM }));
  assert.equal(result.count, 5);
  const fallback = virtualDOM({ total: 5, duplicateText: true, stableKeys: false });
  const deduped = await dispatchNavigation('extract_list', { selector: '.row', container: '#list', scrollStep: 10 }, context({ runDOM: fallback.runDOM }));
  assert.deepEqual(deduped.rows, ['same']);
});

test('list starts above an existing scroll position and large requested steps never skip rows', async () => {
  const dom = virtualDOM({ delayedRender: true });
  dom.container.scrollTop = 90;
  await new Promise(resolve => setTimeout(resolve, 10));
  const result = await dispatchNavigation('extract_list', { selector: '.row', scrollStep: 10000 }, context({ runDOM: dom.runDOM }));
  assert.equal(result.reachedEnd, true);
  assert.equal(result.count, 12);
  assert.deepEqual(result.rows, Array.from({ length: 12 }, (_, index) => `row ${index}`));
});

test('row caps never claim completeness, reject over 5000 and support cap exactly at boundary', async () => {
  for (const maxRows of [2, 3, 4]) {
    const dom = virtualDOM({ total: 4 });
    const result = await dispatchNavigation('extract_list', { selector: '.row', maxRows }, context({ runDOM: dom.runDOM }));
    assert.equal(result.count, maxRows);
    assert.equal(result.reachedEnd, false);
    assert.equal(result.truncationReason, 'maxRows');
  }
  await assert.rejects(dispatchNavigation('extract_list', { selector: '.row', maxRows: 5001 }, context()), { code: 'INVALID_ARGUMENT' });
  const capped = await dispatchNavigation('extract_list', { selector: '.row', maxRows: 5000 }, context({ runDOM: async () => ({
    items: Array.from({ length: 5001 }, (_, index) => ({ key: String(index), text: `row ${index}` })),
    rowOverflow: true, before: { top: 0, height: 10, viewport: 10 }
  }) }));
  assert.equal(capped.count, 5000);
  assert.equal(capped.truncationReason, 'maxRows');
});

test('empty lists require repeated measured boundary stability; no measurable boundary remains incomplete', async () => {
  const empty = virtualDOM({ total: 0 });
  const result = await dispatchNavigation('extract_list', { selector: '.row' }, context({ runDOM: empty.runDOM }));
  assert.deepEqual(result.rows, []);
  assert.equal(result.reachedEnd, true);
  const unknown = virtualDOM({ total: 0, boundary: false });
  const partial = await dispatchNavigation('extract_list', { selector: '.row', timeout: 15 }, context({ runDOM: unknown.runDOM }));
  assert.equal(partial.reachedEnd, false);
  assert.equal(partial.truncationReason, 'deadline');
});

test('list route movement aborts before another scroll; nonexistent explicit container fails', async () => {
  const dom = virtualDOM();
  let checks = 0;
  const ctx = context({ runDOM: dom.runDOM, checked: async () => {
    if (++checks === 4) throw Object.assign(new Error('moved'), { code: 'ROUTE_STALE' });
    return {};
  } });
  await assert.rejects(dispatchNavigation('extract_list', { selector: '.row' }, ctx), { code: 'ROUTE_STALE' });
  assert.equal(dom.getRender(), 0);
  await assert.rejects(dispatchNavigation('extract_list', { selector: '.row', container: '#missing' }, context({ runDOM: dom.runDOM })),
    { code: 'CONTAINER_NOT_FOUND' });
});

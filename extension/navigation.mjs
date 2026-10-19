import { fault, tabInfo, withTimeout } from './core.mjs';

export const NAVIGATION_OPERATIONS = new Set([
  'navigate', 'back', 'reload', 'frames', 'frame_evaluate', 'wait', 'wait_network', 'extract_list'
]);

function navigationUrl(url) {
  if (typeof url !== 'string') throw fault('URL_DENIED', 'A HTTP(S) or file URL is required.');
  try {
    if (['http:', 'https:', 'file:'].includes(new URL(url).protocol)) return url;
  } catch { /* Fail closed before navigation. */ }
  throw fault('URL_DENIED', 'Only HTTP(S) and file navigation is allowed.');
}

function duration(args) {
  const timeout = args.timeout ?? 10000;
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 20000) {
    throw fault('INVALID_ARGUMENT', 'timeout must be between 1 and 20000 milliseconds.');
  }
  return timeout;
}

function frameId(value) {
  if (value !== undefined && (typeof value !== 'string' || !value)) {
    throw fault('INVALID_ARGUMENT', 'frameId must be a nonempty CDP frame ID string.');
  }
}

function flattenFrames(tree, parentId = null, rows = []) {
  if (!tree?.frame || typeof tree.frame.id !== 'string') throw fault('FRAME_UNAVAILABLE', 'Invalid CDP frame tree.');
  rows.push({ frameId: tree.frame.id, parentId, url: tree.frame.url || '', name: tree.frame.name || '' });
  for (const child of tree.childFrames || []) flattenFrames(child, tree.frame.id, rows);
  return rows;
}

async function verifyFrame(ctx, id) {
  frameId(id);
  await ctx.checked();
  const frames = flattenFrames((await ctx.cdp('Page.getFrameTree', {})).frameTree);
  if (id !== undefined && !frames.some(frame => frame.frameId === id)) {
    throw fault('FRAME_NOT_OWNED', 'The CDP frame is not in the routed tab.');
  }
  return frames;
}

// Every DOM invocation is self-contained because runDOM serializes its function.
function waitCondition(args) {
  const visible = element => {
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' &&
      element.getClientRects().length > 0;
  };
  let elements = args.selector ? [...document.querySelectorAll(args.selector)] : [document.body || document.documentElement];
  elements = elements.filter(Boolean);
  const original = elements;
  if (args.text !== undefined) elements = elements.filter(element => (element.textContent || '').includes(args.text));
  if (args.visible !== undefined) elements = elements.filter(element => visible(element) === args.visible);
  const gone = args.textGone === undefined || !original.some(element => (element.textContent || '').includes(args.textGone));
  const requiresPresence = args.text !== undefined || args.visible === true || (args.selector !== undefined && args.textGone === undefined && args.visible !== false);
  const presence = requiresPresence ? elements.length > 0 : args.visible === false ? original.length === 0 || elements.length > 0 : true;
  const matched = presence && gone && (!args.readyState || document.readyState === args.readyState);
  return { matched, count: elements.length, readyState: document.readyState };
}

async function listStep(args) {
  if (args.deadline !== undefined && Date.now() >= args.deadline) return { error: 'DEADLINE' };
  let rows = [...document.querySelectorAll(args.selector)];
  let container;
  if (args.container) {
    container = document.querySelector(args.container);
    if (!container) return { error: 'CONTAINER_NOT_FOUND' };
  } else {
    for (let element = rows[0]?.parentElement; element; element = element.parentElement) {
      if (/(auto|scroll|overlay)/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight + 1) {
        container = element;
        break;
      }
    }
    container ||= document.scrollingElement || document.documentElement;
  }
  const measure = () => ({ top: container.scrollTop, height: container.scrollHeight, viewport: container.clientHeight });
  const settle = () => new Promise(resolve => {
    let observer;
    const finish = () => { clearTimeout(timer); observer?.disconnect(); resolve(); };
    const timer = setTimeout(finish, args.settleMs);
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(finish);
      observer.observe(container, { childList: true, subtree: true, characterData: true });
    }
  });
  if (!args.scroll && container.scrollTop > 0) {
    container.scrollTop = 0;
    await settle();
    if (args.deadline !== undefined && Date.now() >= args.deadline) return { error: 'DEADLINE' };
    rows = [...document.querySelectorAll(args.selector)];
  }
  const before = measure();
  const items = rows.slice(0, args.maxRows + 1).map(element => {
    const text = (element.innerText ?? element.textContent ?? '').trim();
    const key = element.getAttribute('data-row-key') || element.getAttribute('data-key') ||
      element.getAttribute('data-id') || element.id ||
      (element.getAttribute('aria-posinset') ? `position:${element.getAttribute('aria-posinset')}` : '');
    return { key: key ? `key:${key}` : `text:${text}`, text };
  });
  if (args.scroll) {
    // Retain overlap so a large requested step cannot skip rows.
    const step = Math.min(args.scrollStep ?? Infinity, Math.max(1, before.viewport * 0.85));
    container.scrollTop = Math.min(Math.max(0, before.height - before.viewport), before.top + step);
    // Let virtualized renderers react; observation or a short deadline ends this step.
    await settle();
  }
  return { items, before, after: measure(), rowOverflow: rows.length > args.maxRows };
}

async function boundedPoll(ctx, sample, deadline) {
  const remaining = () => Math.max(1, deadline - Date.now());
  while (true) {
    await ctx.checked();
    const result = await withTimeout(sample(), remaining(), 'WAIT_TIMEOUT');
    await ctx.checked();
    if (result.done) return result.value;
    if (Date.now() >= deadline) throw fault('WAIT_TIMEOUT', 'The requested state was not observed before the deadline.');
    await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining())));
  }
}

async function extractList(args, ctx, deadline) {
  if (typeof args.selector !== 'string' || !args.selector) throw fault('INVALID_ARGUMENT', 'A row selector is required.');
  if (args.container !== undefined && (typeof args.container !== 'string' || !args.container)) throw fault('INVALID_ARGUMENT', 'container must be a selector.');
  const maxRows = args.maxRows ?? 500;
  const stableRounds = args.stableRounds ?? 3;
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 5000 ||
      !Number.isInteger(stableRounds) || stableRounds < 2 || stableRounds > 20 ||
      (args.scrollStep !== undefined && (!Number.isFinite(args.scrollStep) || args.scrollStep <= 0))) {
    throw fault('INVALID_ARGUMENT', 'Invalid row cap, stability rounds, or positive scroll step.');
  }
  const remaining = () => Math.max(1, deadline - Date.now());
  const items = new Map();
  let stable = 0, previousGeometry, scroll = false;
  const output = (reachedEnd, reason) => ({ rows: [...items.values()], count: items.size, reachedEnd,
    truncated: !reachedEnd, truncationReason: reason, input: 'DOM', synthetic: true });
  while (Date.now() < deadline) {
    let step;
    try {
      await ctx.checked();
      step = await ctx.runDOM(listStep, { selector: args.selector, container: args.container,
        maxRows, scrollStep: args.scrollStep, scroll, deadline, settleMs: Math.min(150, remaining()) }, args.frameId);
      await ctx.checked();
    } catch (error) {
      if (error.code === 'WAIT_TIMEOUT') return output(false, 'deadline');
      throw error;
    }
    if (step.error === 'DEADLINE') return output(false, 'deadline');
    if (step.error) throw fault(step.error, 'The requested scroll container does not exist.');
    const oldSize = items.size;
    for (const item of step.items) {
      if (items.has(item.key)) continue;
      if (items.size === maxRows) return output(false, 'maxRows');
      items.set(item.key, item.text);
    }
    if (step.rowOverflow || items.size === maxRows) return output(false, 'maxRows');
    const geometry = `${step.before.top}:${step.before.height}:${step.before.viewport}`;
    const boundary = step.before.viewport > 0 && step.before.top + step.before.viewport >= step.before.height - 1;
    stable = boundary && items.size === oldSize && geometry === previousGeometry ? stable + 1 : 0;
    if (stable >= stableRounds) return output(true, null);
    previousGeometry = geometry;
    scroll = true;
  }
  return output(false, 'deadline');
}

export async function dispatchNavigation(operation, args = {}, ctx) {
  if (!NAVIGATION_OPERATIONS.has(operation)) throw fault('UNKNOWN_OPERATION', `Unsupported navigation operation: ${operation}`);
  if (operation === 'navigate') navigationUrl(args.url);
  const deadline = ['wait', 'wait_network', 'extract_list'].includes(operation) ? Math.min(Date.now() + duration(args), Number.isFinite(ctx.deadline) ? ctx.deadline : Infinity) : null;
  const original = ctx;
  if (deadline !== null) {
    ctx = { ...ctx };
    for (const method of ['checked', 'debuggerState', 'runDOM']) {
      ctx[method] = async (...params) => {
        if (Date.now() >= deadline) throw fault('WAIT_TIMEOUT', 'The operation deadline expired.');
        return withTimeout(original[method](...params), Math.max(1, deadline - Date.now()), 'WAIT_TIMEOUT');
      };
    }
  }
  frameId(args.frameId);
  await ctx.checked();
  try {
    if (operation === 'navigate') {
      await ctx.chrome.tabs.update(ctx.tabId, { url: args.url });
      return { ...tabInfo(await ctx.checked()), navigated: true };
    }
    if (operation === 'back') {
      const history = await ctx.cdp('Page.getNavigationHistory', {});
      const entry = history.entries?.[history.currentIndex - 1];
      if (!entry) throw fault('NO_HISTORY', 'There is no previous history entry.');
      navigationUrl(entry.url);
      await ctx.checked();
      await ctx.chrome.tabs.goBack(ctx.tabId);
      return { tabId: ctx.tabId, navigated: true };
    }
    if (operation === 'reload') {
      navigationUrl((await ctx.checked()).url);
      await ctx.chrome.tabs.reload(ctx.tabId);
      return { tabId: ctx.tabId, reloaded: true };
    }
    if (operation === 'frames') {
      const frames = await verifyFrame(ctx);
      for (const frame of frames) {
        await ctx.checked();
        try { frame.title = (await ctx.evaluate('document.title', frame.frameId)).value; }
        catch (error) {
          if (!['FRAME_UNAVAILABLE', 'FRAME_NOT_FOUND', 'EVALUATION_ERROR'].includes(error.code)) throw error;
          frame.title = null; frame.contextAvailable = false; frame.contextError = { code: error.code, message: error.message };
        }
      }
      return { frames };
    }
    if (operation === 'frame_evaluate') {
      if (typeof args.expression !== 'string' || !args.expression.trim()) throw fault('INVALID_ARGUMENT', 'An expression is required.');
      await verifyFrame(ctx, args.frameId);
      return await ctx.evaluate(args.expression, args.frameId);
    }
    if (operation === 'wait') {
      if ((args.selector !== undefined && (typeof args.selector !== 'string' || !args.selector)) ||
           (args.text !== undefined && typeof args.text !== 'string') ||
           (args.textGone !== undefined && typeof args.textGone !== 'string') ||
          (args.visible !== undefined && typeof args.visible !== 'boolean') ||
          (args.readyState !== undefined && !['loading', 'interactive', 'complete'].includes(args.readyState)) ||
           (args.selector === undefined && args.text === undefined && args.textGone === undefined && args.readyState === undefined)) {
        throw fault('INVALID_ARGUMENT', 'Specify a selector, text, or valid readyState condition.');
      }
      return await boundedPoll(ctx, async () => {
        const result = await ctx.runDOM(waitCondition, args, args.frameId);
        return { done: result.matched, value: { ...result, satisfied: true } };
      }, deadline);
    }
    if (operation === 'wait_network') {
      const pattern = args.urlPattern ?? '';
      const event = args.event ?? 'response';
      const since = args.since ?? 'existing';
      if (typeof pattern !== 'string' || !['request', 'response', 'failed'].includes(event) ||
          (!['existing', 'wait'].includes(since) && !(typeof since === 'number' && Number.isFinite(since)))) {
        throw fault('INVALID_ARGUMENT', 'Invalid URL substring, network event, or since boundary.');
      }
      const state = await ctx.debuggerState();
      // Object identity survives buffer eviction; do not use array indices as a cursor.
      const initial = new Set(state.network);
      const urls = new Map();
      return await boundedPoll(ctx, async () => {
        const events = [...state.network];
        for (const entry of events) if (entry.url) urls.set(entry.requestId, entry.url);
        const entry = events.find(item => item.event === event &&
          (since !== 'wait' || !initial.has(item)) &&
          (typeof since !== 'number' || (Number.isFinite(item.timestamp) && item.timestamp >= since)) &&
          (item.url || urls.get(item.requestId) || '').includes(pattern));
        return { done: !!entry, value: entry && { event: { event: entry.event, requestId: entry.requestId,
          url: entry.url || urls.get(entry.requestId) || null, method: entry.method, status: entry.status,
          mimeType: entry.mimeType, timestamp: entry.timestamp, error: entry.error },
        matchedFrom: initial.has(entry) ? 'existing' : 'wait', since,
        observation: 'bounded debugger-attachment buffer; no pre-attachment history or response bodies' } };
      }, deadline);
    }
    return await extractList(args, ctx, deadline);
  } finally {
    if (deadline === null) await ctx.checked();
    else await withTimeout(original.checked(), Math.max(1, deadline - Date.now()), 'WAIT_TIMEOUT');
  }
}

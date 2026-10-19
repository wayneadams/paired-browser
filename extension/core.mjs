export const HOST = 'com.wayneadams.paired_browser';
export const CHUNK_BYTES = 192 * 1024;
export const MAX_RESULT_BYTES = 16 * 1024 * 1024 - 4096;

export function fault(code, message) {
  return Object.assign(new Error(message), { code });
}

export function allowedUrl(value) {
  if (value === 'about:blank') return true;
  try { return ['https:', 'http:', 'file:'].includes(new URL(value).protocol); }
  catch { return false; }
}

export function assertScope(tab, windowId, tabId) {
  if (!Number.isInteger(windowId) || !Number.isInteger(tabId) ||
      !tab || tab.id !== tabId || tab.windowId !== windowId) {
    throw fault('ROUTE_STALE', 'Tab is not in the explicitly routed window.');
  }
  if (!allowedUrl(tab.url || tab.pendingUrl || '')) {
    throw fault('URL_DENIED', 'Browser and extension internal pages are not automation targets.');
  }
  return tab;
}

export function assertAuthorization(args) {
  const value = args?.authorization;
  if (!value || typeof value.sessionId !== 'string' || !value.sessionId ||
      typeof value.pageId !== 'string' || !value.pageId || value.tabId !== args.tabId) {
    throw fault('NOT_OWNED', 'Broker-owned page authorization is required.');
  }
}

// Slice by code points so native JSON framing never contains split surrogate pairs.
export function resultMessages(identity, id, payload) {
  const envelope = { ...identity, kind: 'result', id, ...payload };
  const json = JSON.stringify(envelope);
  const bytes = new TextEncoder().encode(json).length;
  if (bytes > MAX_RESULT_BYTES) throw fault('RESULT_TOO_LARGE', 'Result exceeds the bounded transport limit.');
  if (bytes <= CHUNK_BYTES) return [envelope];
  const pieces = [];
  let piece = '', size = 0;
  for (const point of json) {
    const code = point.codePointAt(0);
    const length = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (size + length > CHUNK_BYTES) { pieces.push(piece); piece = ''; size = 0; }
    piece += point;
    size += length;
  }
  if (piece) pieces.push(piece);
  return pieces.map((data, index) => ({ ...identity, kind: 'chunk', id, index, total: pieces.length, data }));
}

export function tabInfo(tab) {
  return { tabId: tab.id, windowId: tab.windowId, url: tab.url || tab.pendingUrl || '', title: tab.title || '', active: !!tab.active, ...(Number.isInteger(tab.openerTabId) ? { openerTabId: tab.openerTabId } : {}) };
}

export function withTimeout(promise, ms, code = 'TIMEOUT') {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(fault(code, 'Operation timed out; it was not replayed.')), ms);
  })]).finally(() => clearTimeout(timer));
}

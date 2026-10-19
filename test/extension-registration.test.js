import test from 'node:test';
import assert from 'node:assert/strict';

const handlers = {};
const status = { textContent: '' };
const nativeCalls = [], completions = [];
let tab = { id: 8, windowId: 4 }, mapOk = false, moveDuringMap = false;
globalThis.location = { href: 'chrome-extension://test/registration.html?nonce=n' };
globalThis.document = {
  visibilityState: 'hidden',
  querySelector: selector => selector === '#status' ? status : { addEventListener: (type, fn) => { handlers.retry = fn; } },
  addEventListener: (type, fn) => { handlers[type] = fn; }
};
globalThis.chrome = {
  tabs: { getCurrent: async () => ({ ...tab }) },
  runtime: {
    onMessage: { addListener: fn => { handlers.message = fn; } },
    sendMessage: async message => {
      if (message.kind === 'registration.context') return {
        ok: true, tabId: 8, windowId: 4, nonce: 'n', identity: { version: 1, profileId: 'p', bridgeId: 'b', epoch: 'e' }
      };
      completions.push(message);
      return { ok: true };
    },
    sendNativeMessage: async (host, message) => {
      nativeCalls.push({ host, message });
      if (moveDuringMap) tab.windowId = 5;
      return mapOk ? { kind: 'map.ack', ok: true, windowId: 4 } : { kind: 'error', error: { code: 'PARENT_ZERO', message: 'Activate pairing page and Retry.' } };
    }
  }
};
await import('../extension/registration.js');
await new Promise(resolve => setTimeout(resolve, 10));

test('inactive direct map retains page on missing native parent identity', () => {
  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0].host, 'com.wayneadams.paired_browser');
  assert.deepEqual(nativeCalls[0].message, { version: 1, profileId: 'p', bridgeId: 'b', epoch: 'e', kind: 'map', windowId: 4, tabId: 8, nonce: 'n' });
  assert.equal('native' in nativeCalls[0].message, false);
  assert.equal(completions.length, 0);
  assert.match(status.textContent, /Activate/);
});

test('only successful direct map ACK completes the pairing page', async () => {
  mapOk = true;
  await handlers.retry();
  assert.equal(completions.length, 1);
  assert.equal(completions[0].windowId, 4);
  assert.equal(completions[0].identity.epoch, 'e');
});

test('movement during direct native map cannot close the pairing page', async () => {
  moveDuringMap = true;
  await handlers.retry();
  assert.equal(completions.length, 1);
  assert.match(status.textContent, /route changed/);
  tab.windowId = 4;
  moveDuringMap = false;
});

test('hidden visibilitychange does not implicitly retry mapping', () => {
  const calls = nativeCalls.length;
  handlers.visibilitychange();
  assert.equal(nativeCalls.length, calls);
});

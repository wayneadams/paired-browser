import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { allowedUrl, assertScope, assertAuthorization, resultMessages, CHUNK_BYTES, MAX_RESULT_BYTES, withTimeout } from '../extension/core.mjs';

test('public URL policy rejects executable and internal schemes', () => {
  for (const url of ['https://example.com', 'http://localhost:8321', 'file:///C:/test.html', 'about:blank']) assert.equal(allowedUrl(url), true);
  for (const url of ['javascript:alert(1)', 'data:text/html,test', 'edge://settings', 'chrome://newtab', 'chrome-extension://abc/registration.html', 'devtools://x', 'about:blank#x', 'not a URL']) assert.equal(allowedUrl(url), false, url);
});

test('scope checks exact IDs and denies internal targets', () => {
  const tab = { id: 10, windowId: 20, url: 'https://example.com' };
  assert.equal(assertScope(tab, 20, 10), tab);
  for (const [window, id] of [[21, 10], [20, 11], [undefined, 10], ['20', 10]]) {
    assert.throws(() => assertScope(tab, window, id), { code: 'ROUTE_STALE' });
  }
  assert.throws(() => assertScope({ ...tab, url: 'edge://settings' }, 20, 10), { code: 'URL_DENIED' });
});

test('tab operations require matching broker page authorization', () => {
  const args = { tabId: 1, authorization: { sessionId: 's', pageId: 'p', tabId: 1 } };
  assert.doesNotThrow(() => assertAuthorization(args));
  for (const value of [{ tabId: 1 }, { ...args, tabId: 2 }, { ...args, authorization: { sessionId: 's', tabId: 1 } }]) {
    assert.throws(() => assertAuthorization(value), { code: 'NOT_OWNED' });
  }
});

test('small result is a single protocol envelope', () => {
  assert.deepEqual(resultMessages({ version: 1, bridgeId: 'b' }, 'x', { result: { ok: true } }),
    [{ version: 1, bridgeId: 'b', kind: 'result', id: 'x', result: { ok: true } }]);
});

test('large JSON is losslessly chunked on UTF-8 code point boundaries', () => {
  const payload = { result: { text: ('a' + String.fromCodePoint(0x1f600) + '"\\').repeat(70000) } };
  const messages = resultMessages({ version: 1 }, 'x', payload);
  assert.ok(messages.length > 1);
  for (const [index, message] of messages.entries()) {
    assert.equal(message.kind, 'chunk');
    assert.equal(message.index, index);
    assert.equal(message.total, messages.length);
    assert.ok(Buffer.byteLength(message.data) <= CHUNK_BYTES);
    assert.ok(Buffer.byteLength(JSON.stringify(message)) < 1024 * 1024);
    assert.equal(Buffer.from(message.data).toString('utf8'), message.data);
  }
  assert.deepEqual(JSON.parse(messages.map(message => message.data).join('')), { version: 1, kind: 'result', id: 'x', ...payload });
});

test('oversized result is rejected before sending any chunks', () => {
  assert.throws(() => resultMessages({}, 'x', { result: 'x'.repeat(MAX_RESULT_BYTES) }), { code: 'RESULT_TOO_LARGE' });
});

test('timeout reports failure without replaying the operation', async () => {
  let calls = 0;
  const operation = new Promise(resolve => { calls++; setTimeout(() => resolve('late'), 20); });
  await assert.rejects(withTimeout(operation, 1, 'CAPTURE_UNAVAILABLE'), { code: 'CAPTURE_UNAVAILABLE' });
  assert.equal(calls, 1);
  assert.equal(await operation, 'late');
});

test('manifest and registration use MV3 and direct native messaging', async () => {
  const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.type, 'module');
  assert.ok(manifest.permissions.includes('nativeMessaging'));
  const worker = await readFile(new URL('../extension/worker.js', import.meta.url), 'utf8');
  const registration = await readFile(new URL('../extension/registration.js', import.meta.url), 'utf8');
  assert.match(registration, /chrome\.runtime\.sendNativeMessage\(HOST/);
  assert.match(worker, /chrome\.runtime\.connectNative\(HOST/);
  assert.doesNotMatch(worker, /windows\.(update|create)|captureVisibleTab|setDeviceMetricsOverride|bringToFront/);
  const creations = worker.match(/chrome\.tabs\.create\(\{[^}]+\}/g);
  assert.equal(creations.length, 2);
  for (const creation of creations) assert.match(creation, /windowId/);
});

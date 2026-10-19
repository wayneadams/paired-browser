import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { startBroker } from '../src/broker.js';
import { rpc } from '../src/transport.js';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let built = false; try { await fs.access(path.join(root, 'native', 'bin', 'Release', 'net9.0-windows', 'PairedBrowser.Native.exe')); built = true; } catch {}
test('doctor traverses real pipe and native executable without changing live windows', { skip: process.platform !== 'win32' || !built }, async t => {
  const state = { token: randomUUID(), pipe: `\\\\.\\pipe\\paired-live-doctor-${randomUUID()}` };
  const broker = await startBroker({ state }); t.after(() => broker.close());
  const result = await rpc('doctor', {}, { state });
  assert.equal(result.version, 1); assert.ok(Array.isArray(result.windows));
  for (const window of result.windows) {
    assert.ok(['Code', 'msedge'].includes(window.process));
    assert.match(window.hwnd, /^[1-9][0-9]*$/);
    assert.notEqual(window.desktopId, '00000000-0000-0000-0000-000000000000');
    assert.equal(window.desktopHresult, 0);
    assert.ok(window.rect.right > window.rect.left);
  }
  assert.deepEqual(result.bridges, []);
  assert.deepEqual(result.mappings, []);
});

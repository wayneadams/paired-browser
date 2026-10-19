import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, win } from './fixtures.js';
test('explicit workspace-instance registration routes despite ambiguous basename titles', async () => {
  const f = await fixture();
  f.native.push(win(6, 'Code', 'desktop-z', 'workspace-a - Visual Studio Code'));
  await assert.rejects(f.startA(), { code: 'EDITOR_AMBIGUOUS' });
  await f.router.request('editor.register', { workspace: 'C:\\projects\\workspace-a', editorHwnd: '1', instanceId: 'window-one' });
  const s = await f.startA(); assert.equal(s.editorHwnd, '1');
});
test('stale explicit registration never falls back to another same-title window', async () => {
  const f = await fixture();
  await f.router.registerEditor({ workspace: 'C:\\projects\\workspace-a', editorHwnd: '1', instanceId: 'window-one' });
  f.native.find(w => w.hwnd === '1').pid++;
  await assert.rejects(f.startA(), { code: 'EDITOR_MISSING' });
});
test('two registered instances of same workspace require explicit editor selection', async () => {
  const f = await fixture(); f.native.push(win(6, 'Code', 'desktop-a', 'workspace-a - Visual Studio Code'));
  await f.router.registerEditor({ workspace: 'C:\\projects\\workspace-a', editorHwnd: '1', instanceId: 'window-one' });
  await f.router.registerEditor({ workspace: 'c:\\PROJECTS\\workspace-a\\', editorHwnd: '6', instanceId: 'window-two' });
  await assert.rejects(f.startA(), { code: 'EDITOR_AMBIGUOUS' });
  const s = await f.router.start({ workspace: 'C:\\projects\\workspace-a', editorHwnd: '1' }); assert.equal(s.editorHwnd, '1');
});
test('registration cannot bind Edge HWND as a Code context', async () => {
  const f = await fixture();
  await assert.rejects(f.router.registerEditor({ workspace: 'C:\\workspace', editorHwnd: '2', instanceId: 'bad' }), { code: 'EDITOR_MISSING' });
});

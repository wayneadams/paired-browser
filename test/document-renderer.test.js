import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCUMENT_SOURCE_EXPRESSION, renderDocument, renderOwnedDocument, validateDocumentRenderOptions } from '../src/document-renderer.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X2dXkAAAAASUVORK5CYII=', 'base64');
const source = {
  url: 'http://localhost:8321/research/notes/brief.html', title: 'Brief',
  viewport: { width: 1527, height: 1523 }, deviceScaleFactor: 1.25, scroll: { x: 0, y: 320 },
  locale: 'en-US', timezoneId: 'America/Los_Angeles', colorScheme: 'light', reducedMotion: 'reduce', forcedColors: 'none'
};
function renderer({ count = 1, width = 1600, height = 2400, goto, close } = {}) {
  const calls = [];
  const locator = {
    count: async () => count,
    scrollIntoViewIfNeeded: async opts => calls.push(['element-scroll', opts]),
    boundingBox: async () => ({ x: 30, y: 100, width: 900, height: 420 }),
    screenshot: async opts => { calls.push(['element-screenshot', opts]); return png; }
  };
  const page = {
    setDefaultTimeout: ms => calls.push(['timeout', ms]),
    emulateMedia: async opts => calls.push(['media', opts]),
    goto: goto || (async (url, opts) => { calls.push(['goto', url, opts]); return { ok: () => true }; }),
    url: () => source.url,
    evaluate: async (fn, args) => {
      calls.push(['evaluate', fn.toString(), args]);
      if (fn.toString().includes('incompleteImages:')) return { title: 'Rendered brief', scroll: { x: 0, y: 320 }, width, height, incompleteImages: 0 };
    },
    locator: selector => { calls.push(['locator', selector]); return locator; },
    screenshot: async opts => { calls.push(['screenshot', opts]); return png; }
  };
  const browser = {
    newContext: async opts => { calls.push(['context', opts]); return { newPage: async () => page }; },
    version: () => 'test-edge',
    close: close || (async () => calls.push(['close']))
  };
  return { calls, launch: async opts => { calls.push(['launch', opts]); return browser; } };
}

test('offscreen viewport is a real PNG with explicit separate-render provenance and matched settings', async () => {
  const fake = renderer();
  const image = await renderDocument(source, {}, fake);
  assert.equal(image.data, png.toString('base64')); assert.equal(image.width, 1); assert.equal(image.height, 1);
  assert.equal(image.render.mode, 'offscreen-document'); assert.equal(image.render.liveStateCopied, false); assert.equal(image.render.authenticationStateCopied, false);
  assert.deepEqual(image.render.viewport, source.viewport); assert.equal(image.render.deviceScaleFactor, 1.25); assert.equal(image.render.scope, 'viewport');
  assert.equal(fake.calls[0][1].headless, true); assert.equal(fake.calls[0][1].channel, 'msedge');
  const context = fake.calls.find(c => c[0] === 'context')[1];
  assert.deepEqual(context.viewport, source.viewport); assert.equal(context.locale, source.locale); assert.equal(context.timezoneId, source.timezoneId);
  assert.equal(context.serviceWorkers, 'block'); assert.equal(context.acceptDownloads, false); assert.equal(context.storageState, undefined);
  assert.deepEqual(fake.calls.find(c => c[0] === 'media')[1], { media: 'screen', colorScheme: 'light', reducedMotion: 'reduce', forcedColors: 'none' });
  assert.ok(fake.calls.some(c => c[0] === 'evaluate' && c[1].includes('scrollTo') && c[2].y === 320));
  assert.equal(fake.calls.find(c => c[0] === 'screenshot')[1].fullPage, false);
  assert.equal(fake.calls.at(-1)[0], 'close');
});

test('a unique selected figure uses an element screenshot; full-page mode is distinct', async () => {
  const fake = renderer(); const image = await renderDocument(source, { selector: 'figure:nth-of-type(2)' }, fake);
  assert.equal(image.render.scope, 'element'); assert.equal(image.render.selector, 'figure:nth-of-type(2)');
  assert.equal(fake.calls.find(c => c[0] === 'locator')[1], 'css=figure:nth-of-type(2)');
  assert.ok(fake.calls.some(c => c[0] === 'element-screenshot')); assert.equal(fake.calls.some(c => c[0] === 'screenshot'), false);
  const full = renderer(); assert.equal((await renderDocument(source, { fullPage: true }, full)).render.scope, 'full-page');
  assert.equal(full.calls.find(c => c[0] === 'screenshot')[1].fullPage, true);
});

test('invalid render inputs fail before launching and oversized full pages close without capturing', async () => {
  const fake = renderer();
  for (const options of [{ timeout: 0 }, { timeout: 30001 }, { timeout: NaN }, { selector: '' }, { selector: 'figure', fullPage: true }, { fullPage: 'yes' }]) assert.throws(() => validateDocumentRenderOptions(options), { code: 'INVALID_RENDER_OPTIONS' });
  await assert.rejects(renderDocument({ ...source, url: 'edge://settings' }, {}, fake), { code: 'URL_NOT_ALLOWED' });
  await assert.rejects(renderDocument({ ...source, viewport: { width: 0, height: 500 } }, {}, fake), { code: 'INVALID_RENDER_SOURCE' });
  assert.equal(fake.calls.length, 0);
  const huge = renderer({ height: 100000 });
  await assert.rejects(renderDocument(source, { fullPage: true }, huge), { code: 'RENDER_TOO_LARGE' });
  assert.equal(huge.calls.some(c => c[0] === 'screenshot'), false); assert.equal(huge.calls.at(-1)[0], 'close');
});

test('ambiguous target, page failure, and deadline expiry all close the temporary browser', async () => {
  const ambiguous = renderer({ count: 2 });
  await assert.rejects(renderDocument(source, { selector: 'figure' }, ambiguous), { code: 'RENDER_TARGET_NOT_UNIQUE' });
  assert.equal(ambiguous.calls.at(-1)[0], 'close');
  const bad = renderer({ goto: async () => { throw new Error('navigation failed'); } });
  await assert.rejects(renderDocument(source, {}, bad), { code: 'RENDER_UNAVAILABLE' }); assert.equal(bad.calls.at(-1)[0], 'close');
  const stuck = renderer({ goto: () => new Promise(() => {}) });
  await assert.rejects(renderDocument(source, { timeout: 25 }, stuck), { code: 'RENDER_TIMEOUT' }); assert.equal(stuck.calls.at(-1)[0], 'close');
  const cleanup = renderer({ close: async () => { throw new Error('cannot close'); } });
  await assert.rejects(renderDocument(source, {}, cleanup), { code: 'RENDER_CLEANUP_FAILED' });
});

function owned({ workspace, owner = 'session-1', render = async () => ({ mimeType: 'image/png', data: png.toString('base64'), render: { mode: 'offscreen-document' } }) } = {}) {
  const calls = [], renders = [];
  return { calls, renders,
    rpc: async (method, args) => {
      calls.push([method, args]);
      if (method === 'session.list') return { sessions: [{ sessionId: 'session-1', workspace }] };
      assert.equal(method, 'page.evaluate');
      return { page: { sessionId: owner, pageId: 'page-1' }, result: { value: source } };
    },
    render: async (src, opts) => { renders.push([src, opts]); return render(src, opts); }
  };
}

test('owned document orchestration only reads its explicit source, with no live capture or activation', async () => {
  const fake = owned();
  const response = await renderOwnedDocument({ sessionId: 'session-1', pageId: 'page-1', selector: 'figure' }, fake);
  assert.equal(response.page.pageId, 'page-1'); assert.equal(response.result.render.mode, 'offscreen-document');
  assert.deepEqual(fake.calls.map(c => c[0]), ['page.evaluate']);
  assert.deepEqual(fake.calls[0][1], { sessionId: 'session-1', pageId: 'page-1', expression: DOCUMENT_SOURCE_EXPRESSION });
  assert.deepEqual(fake.renders[0][1], { selector: 'figure' });
  const wrong = owned({ owner: 'another-session' });
  await assert.rejects(renderOwnedDocument({ sessionId: 'session-1' }, wrong), { code: 'SESSION_CHANGED' }); assert.equal(wrong.renders.length, 0);
  const missing = owned(); await assert.rejects(renderOwnedDocument({}, missing), { code: 'SESSION_MISSING' }); assert.equal(missing.calls.length, 0);
});

test('document output uses workspace PNG boundaries and exclusive saving before renderer work', async t => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scratch');
  await fs.mkdir(root, { recursive: true }); const workspace = await fs.mkdtemp(path.join(root, 'document-render-'));
  t.after(async () => { const resolved = await fs.realpath(workspace); assert.ok(resolved.startsWith(await fs.realpath(root) + path.sep)); await fs.rm(resolved, { recursive: true, force: true }); await fs.rmdir(root).catch(() => {}); });
  const fake = owned({ workspace });
  const response = await renderOwnedDocument({ sessionId: 'session-1', path: 'figures/review.png' }, fake);
  assert.deepEqual(await fs.readFile(response.result.savedPath), png); assert.equal(response.result.width, 1);
  await assert.rejects(renderOwnedDocument({ sessionId: 'session-1', path: 'figures/review.png' }, fake), { code: 'SCREENSHOT_EXISTS' });
  await assert.rejects(renderOwnedDocument({ sessionId: 'session-1', path: '../outside.png' }, fake), { code: 'SCREENSHOT_OUTSIDE_WORKSPACE' });
  assert.equal(fake.renders.length, 1); assert.equal(fake.calls.filter(c => c[0] === 'page.evaluate').length, 1);
});

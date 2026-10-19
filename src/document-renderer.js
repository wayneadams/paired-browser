import { BrowserError, fail } from './errors.js';
import { prepareScreenshotPath, saveScreenshot } from './screenshots.js';

// Read through the broker's owned-page route. Never inspect a global active tab.
export const DOCUMENT_SOURCE_EXPRESSION = `(() => ({
  url: location.href, title: document.title,
  viewport: { width: innerWidth, height: innerHeight }, deviceScaleFactor: devicePixelRatio,
  scroll: { x: Math.max(0, scrollX), y: Math.max(0, scrollY) },
  locale: navigator.language, timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
  colorScheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference',
  forcedColors: matchMedia('(forced-colors: active)').matches ? 'active' : 'none'
}))()`;

export function validateDocumentRenderOptions({ selector, fullPage, timeout = 30000 } = {}) {
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30000) fail('INVALID_RENDER_OPTIONS', 'Render timeout must be an integer from 1 to 30000 ms.');
  if (selector !== undefined && (typeof selector !== 'string' || !selector.trim() || selector.length > 4000)) fail('INVALID_RENDER_OPTIONS', 'Supply a nonempty CSS selector of at most 4000 characters.');
  if (fullPage !== undefined && typeof fullPage !== 'boolean') fail('INVALID_RENDER_OPTIONS', 'fullPage must be a boolean.');
  if (selector !== undefined && fullPage === true) fail('INVALID_RENDER_OPTIONS', 'Choose either a selected element or a full-page render.');
  return { ...(selector === undefined ? {} : { selector }), fullPage: fullPage === true, timeout };
}

function validateSource(source) {
  let url;
  try { url = new URL(source?.url); } catch { fail('INVALID_RENDER_SOURCE', 'The owned page did not supply a document URL.'); }
  if (!['http:', 'https:', 'file:'].includes(url.protocol)) fail('URL_NOT_ALLOWED', 'Document rendering accepts only HTTP(S) and file documents.');
  const { width, height } = source.viewport || {}, scale = source.deviceScaleFactor;
  if (![width, height].every(n => Number.isInteger(n) && n >= 1 && n <= 8192) || !Number.isFinite(scale) || scale < 0.5 || scale > 4) fail('INVALID_RENDER_SOURCE', 'The source viewport or device scale is outside the supported render bounds.');
  checkSize(width, height, scale);
  if (![source.scroll?.x, source.scroll?.y].every(n => Number.isFinite(n) && n >= 0)) fail('INVALID_RENDER_SOURCE', 'The source did not supply valid scroll coordinates.');
  return { ...source, url: url.href };
}

function checkSize(width, height, scale) {
  if (![width, height].every(n => Number.isFinite(n) && n > 0 && n * scale <= 32767) || Math.ceil(width * scale) * Math.ceil(height * scale) > 64000000) fail('RENDER_TOO_LARGE', 'The selected render exceeds 64 million pixels or 32767 pixels on one axis. Select a smaller element or viewport.');
}

// The only browser launched here is a disposable HEADLESS instance. No persistent
// profile, user cookies, live DOM, debugger connection, or Edge HWND is reused.
export async function renderDocument(source, options = {}, { launch } = {}) {
  source = validateSource(source);
  const { selector, fullPage, timeout } = validateDocumentRenderOptions(options);
  const deadline = Date.now() + timeout;
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) fail('RENDER_TIMEOUT', 'Offscreen document rendering timed out.');
    return ms;
  };
  let browser, timer, result;
  try {
    let launcher = launch;
    if (!launcher) {
      const { chromium } = await import('playwright-core');
      launcher = settings => chromium.launch(settings);
    }
    browser = await launcher({ channel: 'msedge', headless: true, timeout: remaining() });
    const work = async () => {
      const media = { colorScheme: source.colorScheme, reducedMotion: source.reducedMotion, forcedColors: source.forcedColors };
      const context = await browser.newContext({ viewport: source.viewport, deviceScaleFactor: source.deviceScaleFactor, locale: source.locale, timezoneId: source.timezoneId, ...media, acceptDownloads: false, serviceWorkers: 'block' });
      const page = await context.newPage();
      page.setDefaultTimeout(remaining());
      await page.emulateMedia({ media: 'screen', ...media });
      const response = await page.goto(source.url, { waitUntil: 'load', timeout: remaining() });
      if (response && !response.ok()) fail('RENDER_HTTP_ERROR', 'The document server returned an unsuccessful response.', { url: page.url(), status: response.status() });
      let target;
      if (selector !== undefined) {
        target = page.locator(`css=${selector}`);
        const count = await target.count();
        if (count !== 1) fail('RENDER_TARGET_NOT_UNIQUE', 'The document selector must match exactly one element.', { selector, count });
        await target.scrollIntoViewIfNeeded({ timeout: remaining() });
      } else if (!fullPage) await page.evaluate(({ x, y }) => window.scrollTo(x, y), source.scroll);
      await page.evaluate(async () => {
        await document.fonts.ready;
        const images = [...document.images].filter(img => {
          const r = img.getBoundingClientRect();
          return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
        });
        await Promise.all(images.map(img => img.decode().catch(() => {})));
      });
      const layout = await page.evaluate(() => ({
        title: document.title, scroll: { x: scrollX, y: scrollY },
        width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0, innerWidth),
        height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0, innerHeight),
        incompleteImages: [...document.images].filter(img => !img.complete || (img.currentSrc && !img.naturalWidth)).length
      }));
      const box = target ? await target.boundingBox({ timeout: remaining() }) : fullPage ? layout : source.viewport;
      if (!box) fail('RENDER_TARGET_HIDDEN', 'The selected element has no visible bounding box.');
      checkSize(box.width, box.height, source.deviceScaleFactor);
      const png = target
        ? await target.screenshot({ type: 'png', timeout: remaining() })
        : await page.screenshot({ type: 'png', fullPage, timeout: remaining() });
      return {
        mimeType: 'image/png', data: png.toString('base64'), width: png.readUInt32BE(16), height: png.readUInt32BE(20),
        render: {
          mode: 'offscreen-document', engine: 'headless-msedge', browserVersion: browser.version(),
          sourceUrl: source.url, renderedUrl: page.url(), title: layout.title,
          viewport: source.viewport, deviceScaleFactor: source.deviceScaleFactor,
          media: { type: 'screen', ...media }, locale: source.locale, timezoneId: source.timezoneId,
          scope: selector === undefined ? (fullPage ? 'full-page' : 'viewport') : 'element',
          ...(selector === undefined ? {} : { selector }), scroll: layout.scroll,
          sourceReloaded: true, liveStateCopied: false, authenticationStateCopied: false,
          incompleteImages: layout.incompleteImages,
          notice: 'Separate render of the document URL. Cookies, live DOM, form state, and interactive state from the paired tab were not copied.'
        }
      };
    };
    result = await Promise.race([work(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new BrowserError('RENDER_TIMEOUT', 'Offscreen document rendering timed out.')), remaining());
    })]);
  } catch (error) {
    if (error.name === 'BrowserError') throw error;
    if (error.name === 'TimeoutError') fail('RENDER_TIMEOUT', 'Offscreen document rendering timed out.', { reason: error.message });
    fail('RENDER_UNAVAILABLE', 'Could not render the document in temporary headless Edge. No live-tab screenshot was substituted.', { reason: error.message });
  } finally {
    clearTimeout(timer);
    if (browser) {
      try { await browser.close(); }
      catch (error) { fail('RENDER_CLEANUP_FAILED', 'Could not confirm that the temporary renderer closed.', { reason: error.message }); }
    }
  }
  return result;
}

// Shared MCP/CLI adapter path. Source authorization still uses the existing
// broker; rendering never dispatches open/activate/navigate/screenshot to Edge.
export async function renderOwnedDocument({ sessionId, pageId, path, ...options }, { rpc, render = renderDocument }) {
  validateDocumentRenderOptions(options);
  if (!sessionId) fail('SESSION_MISSING', 'An existing paired session and owned document are required.');
  let target;
  if (path !== undefined) {
    const listing = await rpc('session.list');
    const session = listing.sessions.find(s => s.sessionId === sessionId);
    if (!session) fail('SESSION_MISSING', 'Render session is no longer active.');
    target = await prepareScreenshotPath(path, session.workspace);
  }
  const response = await rpc('page.evaluate', { sessionId, ...(pageId === undefined ? {} : { pageId }), expression: DOCUMENT_SOURCE_EXPRESSION });
  if (response.page?.sessionId !== sessionId) fail('SESSION_CHANGED', 'The document source belongs to a different session.');
  const source = validateSource(response.result?.value);
  const image = await render(source, options);
  if (target) Object.assign(image, await saveScreenshot(image, target));
  return { page: response.page, result: image };
}

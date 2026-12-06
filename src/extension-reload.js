import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nativeExecutable } from './native.js';
import { fail } from './errors.js';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

// Adapter-side like render-document: works with the existing broker/bridge,
// without restarting their connections or granting WebUI scripting access.
export async function reloadOwnedExtension(params, { rpc }) {
  if (!/^[a-p]{32}$/.test(params.extensionId || '')) fail('INVALID_EXTENSION_ID', 'An exact installed extension ID is required.');
  if (params.expectedVersion !== undefined && !/^\d+(\.\d+){0,3}$/.test(params.expectedVersion)) fail('INVALID_VERSION', 'Expected version must be a numeric manifest version.');
  const route = { sessionId: params.sessionId };
  const { pages } = await rpc('page.list', route);
  const page = pages.find(p => p.pageId === params.pageId && p.present);
  if (!page || !/^edge:\/\/extensions\/(?:[?#].*)?$/.test(page.url)) fail('EXTENSIONS_PAGE_REQUIRED', 'Explicitly own or borrow an edge://extensions/ tab in this session before reloading an extension.');
  const doctor = await rpc('doctor');
  const session = doctor.sessions.find(s => s.sessionId === params.sessionId);
  const mapping = doctor.mappings.find(m => m.profileId === page.profileId && m.windowId === page.windowId && m.bridgeId === session.bridgeId && m.epoch === session.epoch);
  if (!mapping) fail('ROUTE_STALE', 'The session has no current paired Edge mapping.');
  const args = ['extension-reload', `--hwnd=${mapping.identity.hwnd}`, `--pid=${mapping.identity.pid}`,
    `--start-time=${mapping.identity.startTime}`, `--desktop=${session.desktopId}`, `--extension-id=${params.extensionId}`];
  if (params.expectedVersion !== undefined) args.push(`--expected-version=${params.expectedVersion}`);
  if (params.inspect) args.push('--inspect');
  if (!page.active) {
    // Native selection is permitted only when inventory proves this is the sole
    // Extensions manager in the verified window and this session leases it.
    const bridge = doctor.bridges.find(b => b.bridgeId === session.bridgeId);
    const managers = bridge.windows.find(w => w.windowId === page.windowId).tabs.filter(t => /^edge:\/\/extensions\/(?:[?#].*)?$/.test(t.url));
    if (managers.length !== 1 || managers[0].tabId !== page.tabId) fail('EXTENSIONS_TAB_AMBIGUOUS', 'Select the leased Extensions manager manually when more than one manager tab exists.');
    args.push('--select-manager');
  }
  const sideBySide = fileURLToPath(new URL('../native/bin/Release/extension-dev/PairedBrowser.Native.exe', import.meta.url));
  const executable = process.env.PAIRED_BROWSER_EXTENSION_NATIVE ||
    (await fs.access(sideBySide).then(() => sideBySide, () => null)) || await nativeExecutable();
  let result;
  try {
    const { stdout } = await exec(executable, args, { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 });
    result = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  } catch (error) {
    fail('EXTENSION_RELOAD_FAILED', 'Native extension reload failed; read the result before repeating a mutation.', { reason: error.stderr || error.message });
  }
  // A successful action cannot silently transfer this page into another window.
  const after = await rpc('page.list', route);
  if (!after.pages.some(p => p.pageId === page.pageId && p.present && p.active && p.url === page.url))
    fail('ROUTE_CHANGED_DURING_OPERATION', 'Extensions tab changed during reload; the reload may have occurred.', { result });
  return { page, result };
}

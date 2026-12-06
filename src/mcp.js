#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { rpc } from './transport.js';
import { errorObject, fail } from './errors.js';
import { prepareScreenshotPath, saveScreenshot } from './screenshots.js';
import { requireCaptureOptions } from './capture-options.js';
import { renderOwnedDocument } from './document-renderer.js';
import { reloadOwnedExtension } from './extension-reload.js';
import { claudeSession } from './claude-desktop.js';
const server = new McpServer({ name: 'paired-browser', version: '0.3.0' });
// This adapter has one workspace/session context. It cannot silently select another workspace.
let activeSession = process.env.PAIRED_BROWSER_SESSION || null;
let startingSession = null;
const claude = claudeSession();
const page = { pageId: z.string().optional().describe('Opaque page handle. Omit to use this session’s current owned page.') };
const framed = { ...page, frameId: z.string().optional().describe('Opaque CDP frame ID from browser_list_frames. Omit for top frame.') };
const input = { ...framed, activate: z.boolean().optional().describe('Explicitly activate this TAB if input needs it. Never focuses its window or switches desktops.') };
const mods = { ctrl: z.boolean().optional(), alt: z.boolean().optional(), shift: z.boolean().optional(), meta: z.boolean().optional() };
const point = { selector: z.string().optional(), x: z.number().finite().optional(), y: z.number().finite().optional() };
const timeout = z.number().int().min(1).max(20000).optional();
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
function tool(name, description, schema, fn, readOnly = false) {
  server.registerTool(name, { description, inputSchema: schema, annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: readOnly, openWorldHint: true } }, async args => {
    try { return await fn(args); } catch (error) { return { ...text({ error: errorObject(error) }), isError: true }; }
  });
}
async function sessionId() {
  if (activeSession) return activeSession;
  if (!startingSession) startingSession = (async () => {
    const workspace = process.env.PAIRED_BROWSER_WORKSPACE || process.cwd();
    const params = { workspace, ...(claude ? { claude } : {}), launch: process.env.PAIRED_BROWSER_AUTO_LAUNCH !== '0', ...(process.env.PAIRED_BROWSER_EDITOR_HWND ? { editorHwnd: process.env.PAIRED_BROWSER_EDITOR_HWND } : {}), ...(process.env.PAIRED_BROWSER_PROFILE_ID ? { profileId: process.env.PAIRED_BROWSER_PROFILE_ID } : {}), ...(process.env.PAIRED_BROWSER_WINDOW_ID ? { windowId: Number(process.env.PAIRED_BROWSER_WINDOW_ID) } : {}), ...(process.env.PAIRED_BROWSER_EDGE_PROFILE_DIRECTORY ? { edgeProfileDirectory: process.env.PAIRED_BROWSER_EDGE_PROFILE_DIRECTORY } : {}) };
    const result = await rpc('session.start', params);
    activeSession = result.sessionId;
    return activeSession;
  })().finally(() => { startingSession = null; });
  return startingSession;
}
async function action(method, args = {}) {
  try { return await rpc(method, { ...args, sessionId: await sessionId() }); }
  catch (error) {
    // A broker restart forgets handles before anything is dispatched. Recreate once;
    // do not retry ROUTE_STALE or mutation timeouts, whose outcome may be unknown.
    // Opening a page is safe to redo after ROUTE_STALE: the route is checked before anything is dispatched.
    // This follows a Claude session that moved to another desktop. Its old tabs stay in the old Edge window.
    if (claude && error.code === 'ROUTE_STALE' && method === 'page.open') await rpc('session.end', { sessionId: activeSession, cleanup: false });
    else if (error.code !== 'SESSION_MISSING') throw error;
    activeSession = null;
    return rpc(method, { ...args, sessionId: await sessionId() });
  }
}
tool('browser_status', 'Read native editor/Edge desktop pairings and bridge registration. Does not open tabs or focus windows.', {}, async () => text(await rpc('doctor')), true);
tool('browser_session', 'Show this adapter’s session, or end it. If no session exists yet, inspecting it may create one; creating a session can launch a new Edge window on the VS Code or Claude window’s desktop when auto-launch is enabled.', { action: z.enum(['current', 'end']), cleanup: z.boolean().optional() }, async args => {
  if (args.action === 'current') return text({ sessionId: await sessionId(), ...(await rpc('session.list')) });
  if (!activeSession) return text({ ended: false, reason: 'No session created.' });
  const result = await rpc('session.end', { sessionId: activeSession, cleanup: args.cleanup !== false }); activeSession = null; return text(result);
});
tool('browser_open', 'Open a new owned tab in the verified paired Edge window. If no paired Edge window exists on the VS Code or Claude window’s desktop, auto-launch may open a new Edge window there first. Background by default. Never focuses or resizes an existing window.', { url: z.string(), background: z.boolean().optional() }, async args => text(await action('page.open', args)));
tool('browser_tabs', 'List only this session’s owned and explicitly borrowed pages.', {}, async () => text(await action('page.list')), true);
tool('browser_reload_extension', 'Explicitly reload one unpacked extension by exact ID using its native Reload control in an owned or borrowed edge://extensions/ tab. Selects only that tab when inventory and accessibility prove it is the unique Extensions manager in the paired window. No WebUI scripting, browser restart, focus, address-bar input, or window movement. Requires explicit authorization to reload the target extension. expectedVersion verifies the loaded manifest version; inspect reads the target card without reloading. Reconnect the MCP adapter after installation to expose this tool.', {
  pageId: z.string(), extensionId: z.string().regex(/^[a-p]{32}$/), expectedVersion: z.string().regex(/^\d+(\.\d+){0,3}$/).optional(), inspect: z.boolean().optional()
}, async args => text(await reloadOwnedExtension({ ...args, sessionId: await sessionId() }, { rpc })));
tool('browser_adopt', 'Explicitly borrow an existing tab in the paired window. Requires an exclusive lease. Borrowed tabs are never closed on cleanup.', { tabId: z.number().int() }, async args => text(await action('page.adopt', args)));
tool('browser_snapshot', 'Read the owned page/frame DOM snapshot. No global active tab fallback.', framed, async args => text(await action('page.snapshot', args)), true);
tool('browser_evaluate', 'Evaluate a JavaScript expression in this owned page/frame. Mutating expressions are not retried. Scripts are powerful; do not use them to bypass window/session routing.', { ...framed, expression: z.string() }, async args => text(await action('page.evaluate', args)));
tool('browser_click', 'Click using synthetic DOM by default, or mode:cdp for measured browser mouse events. CDP needs active tab and top-frame coordinates; no hidden focus or retry.', { ...input, ...point, ...mods, mode: z.enum(['dom', 'cdp']).optional() }, async args => text(await action(args.mode === 'cdp' ? 'page.pointer_click' : 'page.click', args)));
tool('browser_fill', 'Fill a CSS-selected input with framework-aware synthetic DOM events. Never blindly repeats input.', { ...framed, selector: z.string(), value: z.string() }, async args => text(await action('page.fill', args)));
tool('browser_select', 'Select an option by value using synthetic DOM events.', { ...framed, selector: z.string(), value: z.string() }, async args => text(await action('page.select', args)));
tool('browser_screenshot', 'Capture target-bound live page PNG. Before live screenshots, select the same owned pageId with browser_activate, or pass activate:true here. Tab selection can enable capture while its window remains cloaked on another desktop; success is not guaranteed. Never focus, raise, restore, move, or resize the OS window or switch desktops. Timeout defaults to 20s; do not retry a request still in flight. focusEmulation is an explicit experiment that changes page-visible focus/visibility, not a required step or guaranteed fix. Optional workspace path saves PNG without overwrite; image is still returned.', { ...page, path: z.string().min(1).optional(), activate: z.boolean().optional().describe('Set true for live screenshots unless this same owned tab was already explicitly selected. Selects only the tab within its paired window; does not focus the OS window or switch desktops. No implicit activation when omitted.'), timeout: z.number().int().min(1).max(20000).optional(), focusEmulation: z.boolean().optional() }, async args => {
  const owner = await sessionId();
  if(args.timeout!==undefined||args.focusEmulation===true)await requireCaptureOptions(owner,rpc);
  let target;
  if (args.path !== undefined) {
    const listing = await rpc('session.list');
    const session = listing.sessions.find(s => s.sessionId === owner);
    if (!session) fail('SESSION_MISSING', 'Screenshot session is no longer active.');
    target = await prepareScreenshotPath(args.path, session.workspace);
  }
  let response;
  try { response=await action('page.screenshot',args); }
  catch(error){
    if(['CAPTURE_UNAVAILABLE','CAPTURE_IN_PROGRESS','CAPTURE_RESTORE_FAILED'].includes(error.code)){
      try {
        const status=await rpc('doctor',{}, {timeout:3000});const session=status.sessions.find(s=>s.sessionId===owner);
        const mapping=status.mappings.find(m=>m.bridgeId===session?.bridgeId&&m.windowId===session?.windowId);const native=status.windows.find(w=>String(w.hwnd)===mapping?.hwnd);
        if(native)error.details={...(error.details||{}),nativeWindow:{cloaked:!!native.cloaked,minimized:!!native.iconic},...(native.cloaked?{desktopHint:'The paired Edge window is cloaked, usually because its Windows desktop is not being shown. Painting does not guarantee surface presentation; no desktop switch was performed.'}:{})};
      }catch{ /* Preserve the original capture failure when diagnostics are unavailable. */ }
    }
    throw error;
  }
  const image = response.result;
  if (target) {
    if (response.page.sessionId !== owner) fail('SESSION_CHANGED', 'Session changed during capture; no file was saved.');
    Object.assign(image, await saveScreenshot(image, target));
  }
  if (typeof image?.data !== 'string' || image.mimeType !== 'image/png') return text(response);
  return { content: [{ type: 'text', text: JSON.stringify({ page: response.page, mimeType: image.mimeType, ...(image.capture?{capture:image.capture}:{}), ...(target ? { savedPath: image.savedPath, bytesSaved: image.bytesSaved, width: image.width, height: image.height } : {}) }) }, { type: 'image', data: image.data, mimeType: image.mimeType }] };
});
tool('browser_render_document', 'Explicitly re-render the owned static document in temporary headless Edge, independent of Windows desktop visibility. Uses the measured viewport, device scale, screen media, locale, and timezone. Returns a real PNG labelled offscreen-document, NOT a screenshot of the live tab; cookies, live DOM, and form state are not copied. Never activates or changes the paired window. Optional unique CSS selector captures a figure; fullPage captures the document instead of the current scroll viewport. Optional workspace PNG path never overwrites. Not an automatic live-capture fallback.', { ...page, selector: z.string().min(1).max(4000).optional(), fullPage: z.boolean().optional(), timeout: z.number().int().min(1).max(30000).optional(), path: z.string().min(1).optional() }, async args => {
  const response = await renderOwnedDocument({ ...args, sessionId: await sessionId() }, { rpc });
  const { data, ...metadata } = response.result;
  return { content: [{ type: 'text', text: JSON.stringify({ page: response.page, ...metadata }) }, { type: 'image', data, mimeType: 'image/png' }] };
});
tool('browser_close', 'Close an owned page. Borrowed pages are released without closing the user’s tab.', page, async args => text(await action('page.close', args)));
tool('browser_pin', 'Preserve an owned deliverable tab when ending the session.', { ...page, pinned: z.boolean().optional() }, async args => text(await action('page.pin', args)));
tool('browser_activate', 'Explicitly select the owned TAB within its paired window. Use before live screenshots on the same pageId, including when the window is cloaked on another desktop. Selects only the tab; does not focus, restore, move, or resize the OS window or switch desktops. Screenshot success is not guaranteed.', page, async args => text(await action('page.activate', args)));
tool('browser_console', 'Read collected console events for this page. Collection begins when the debugger attaches; historical events are not guaranteed.', page, async args => text(await action('page.console', args)), true);
tool('browser_network', 'Read collected network events for this page. Collection begins when enabled; historical events are not guaranteed.', page, async args => text(await action('page.network', args)), true);
tool('browser_dialog', 'Inspect or handle an existing page JavaScript dialog through CDP. Does not arm future dialogs.', { ...page, accept: z.boolean().optional(), promptText: z.string().optional() }, async args => text(await action('page.dialog', args)));
tool('browser_type', 'Insert text through CDP into a uniquely selected text control; optional clear selects existing text. Reports measured readback. Requires active top-frame tab; never retries refused input.', { ...input, selector: z.string(), text: z.string().max(100000), clear: z.boolean().optional() }, async args => text(await action('page.type_text', args)));
tool('browser_press_key', 'Send a named key or character through CDP to the focused control in this active owned tab. Modifiers supported. Application delivery is not guaranteed.', { ...input, ...mods, key: z.string().min(1).max(64), code: z.string().optional() }, async args => text(await action('page.press_key', args)));
tool('browser_hover', 'Hover a unique visible element or viewport point through CDP. No implicit scroll, window focus, or event replay.', { ...input, ...point, ...mods }, async args => text(await action('page.hover', args)));
tool('browser_double_click', 'Send two CDP press/release pairs with increasing clickCount to a measured visible target.', { ...input, ...point, ...mods }, async args => text(await action('page.double_click', args)));
tool('browser_right_click', 'Send a CDP right click for an in-page context menu. Native Edge menus are not controlled.', { ...input, ...point, ...mods }, async args => text(await action('page.right_click', args)));
tool('browser_scroll', 'Selector alone centers an owned element. DOM x/y deltas scroll page/container; CDP wheel deltaX/deltaY uses selector or viewport x/y. Reports mode; never resizes the browser.', { ...input, selector: z.string().optional(), x: z.number().finite().optional(), y: z.number().finite().optional(), deltaX: z.number().finite().optional(), deltaY: z.number().finite().optional() }, async args => text(await action('page.scroll', args)));
tool('browser_drag', 'Drag between measured top-frame CSS targets with bounded CDP mouse events. HTML5 drag acceptance is not guaranteed; no mutation retry.', { ...input, ...mods, startSelector: z.string(), endSelector: z.string(), steps: z.number().int().min(1).max(60).optional() }, async args => text(await action('page.drag', args)));
tool('browser_drop_data', 'Dispatch disclosed synthetic drag/drop events carrying MIME text on one owned target. This does not upload disk files.', { ...framed, selector: z.string(), data: z.record(z.string()) }, async args => text(await action('page.drop_data', args)));
tool('browser_set_date', 'Set a real YYYY-MM-DD date in a native date or discoverable masked input with readback/min/max validation. Calendar picker navigation is not yet supported.', { ...framed, selector: z.string(), date: z.string(), timeout, wait_ms: z.number().int().min(0).max(20000).optional() }, async args => text(await action('page.set_date', args)));
tool('browser_select_option', 'Select native/custom scoped options by exact value/text then unambiguous partial text, with measured readback. Multi-select supported where provable.', { ...framed, selector: z.string(), option: z.string().optional(), value: z.string().optional(), values: z.array(z.string()).optional(), timeout, wait_ms: z.number().int().min(0).max(20000).optional() }, async args => text(await action('page.select_option', args)));
tool('browser_set_combobox', 'Fill an autocomplete query, wait for scoped ARIA options, and select measured single/multiple values. Does not guess from surrounding text.', { ...framed, selector: z.string(), value: z.string().optional(), values: z.array(z.string()).optional(), query_chars: z.number().int().min(1).max(1000).optional(), timeout, wait_ms: z.number().int().min(0).max(20000).optional() }, async args => text(await action('page.set_combobox', args)));
tool('browser_check', 'Idempotently set and verify a native checkbox/radio using synthetic DOM events.', { ...framed, selector: z.string(), checked: z.boolean(), timeout, wait_ms: z.number().int().min(0).max(20000).optional() }, async args => text(await action('page.check', args)));
tool('browser_navigate', 'Navigate this owned page to HTTP(S)/file URL. Does not replace a user tab unless explicitly borrowed, or create another window.', { ...page, url: z.string() }, async args => text(await action('page.navigate', args)));
tool('browser_back', 'Navigate back only after validating the owned page history destination URL.', page, async args => text(await action('page.back', args)));
tool('browser_reload', 'Reload this owned page without changing focus or window geometry.', page, async args => text(await action('page.reload', args)));
tool('browser_list_frames', 'List this owned tab’s fresh CDP frame IDs, URLs, parent relationships and readable titles. IDs are not global browser frame indexes.', page, async args => text(await action('page.frames', args)), true);
tool('browser_select_frame', 'Evaluate in an explicitly identified frame of this owned tab. Rejects unknown/stale frames; does not change global current frame state.', { ...framed, frameId: z.string(), expression: z.string().optional() }, async args => text(await action('page.frame_evaluate', { ...args, expression: args.expression || 'document.body?.innerText || document.documentElement?.textContent || ""' })));
tool('browser_wait', 'Wait for selector/text/visibility/document state in the owned frame with bounded polling and repeated routing checks. visible:false includes disappearance; textGone waits for text removal.', { ...framed, selector: z.string().optional(), text: z.string().optional(), textGone: z.string().optional(), visible: z.boolean().optional(), readyState: z.enum(['loading', 'interactive', 'complete']).optional(), timeout }, async args => text(await action('page.wait', args)), true);
tool('browser_wait_for_network', 'Wait for buffered/new CDP request, response, or failure metadata by URL substring. History starts at debugger attachment; no response bodies.', { ...page, urlPattern: z.string().optional(), event: z.enum(['request', 'response', 'failed']).optional(), since: z.union([z.enum(['existing', 'wait']), z.number()]).optional(), timeout }, async args => text(await action('page.wait_network', args)), true);
tool('browser_extract_list', 'Read repeating/virtualized rows by bounded container scrolling and deduplication. Returns reachedEnd and cap/deadline evidence rather than assuming completeness.', { ...framed, selector: z.string(), container: z.string().optional(), maxRows: z.number().int().min(1).max(5000).optional(), stableRounds: z.number().int().min(2).max(20).optional(), scrollStep: z.number().positive().optional(), timeout }, async args => text(await action('page.extract_list', args)));
tool('browser_get_new_tab', 'Claim exactly one unleased same-window popup whose opener is this owned page. Never adopts by recency or moves cross-window popups.', { ...page, tabId: z.number().int().optional() }, async args => text(await action('page.new_tab', args)));
tool('browser_switch_tab', 'Select an already-owned page handle for subsequent tools; optionally activate that TAB only. Never selects another session’s tab.', { pageId: z.string(), activate: z.boolean().optional() }, async args => text(await action('page.switch', args)));
tool('browser_upload_file', 'Attach broker-validated absolute regular-file paths contained in this workspace to one file input, with readback. Folders, symlinks, outside paths and hardlinks are refused.', { ...framed, selector: z.string().optional(), files: z.array(z.string()).min(1).max(50) }, async args => text(await action('page.upload_file', args)));
tool('browser_drop_file', 'Attach workspace files via a unique hidden input near the target, or a CDP-intercepted page chooser. Chooser click requires active top-frame tab; no global native dialog automation.', { ...input, selector: z.string(), files: z.array(z.string()).min(1).max(50) }, async args => text(await action('page.drop_file', args)));
tool('browser_download', 'Start an explicitly requested HTTP(S) download with this Edge profile. Optional safe filename is relative to Downloads; never overrides global download preferences.', { ...page, url: z.string(), filename: z.string().optional() }, async args => text(await action('page.download', args)));
tool('browser_downloads', 'Read only download handles initiated by this session, not the user’s global download history.', page, async args => text(await action('page.downloads', args)), true);
tool('browser_download_status', 'Read progress for one opaque session-owned download handle. Does not cancel, delete, or open downloaded files.', { ...page, downloadId: z.string() }, async args => text(await action('page.download_status', args)), true);
await server.connect(new StdioServerTransport());
// Adapter shutdown intentionally does not close tabs: pinned deliverables and a temporary
// client disconnect must survive. Session end is explicit; broker restart invalidates handles.

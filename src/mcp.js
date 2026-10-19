#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { rpc } from './transport.js';
import { errorObject } from './errors.js';
const server = new McpServer({ name: 'paired-browser', version: '0.1.0' });
// This adapter has one workspace/session context. It cannot silently select another workspace.
let activeSession = process.env.PAIRED_BROWSER_SESSION || null;
let startingSession = null;
const page = { pageId: z.string().optional().describe('Opaque page handle. Omit to use this session’s current owned page.') };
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
    const params = { workspace, ...(process.env.PAIRED_BROWSER_EDITOR_HWND ? { editorHwnd: process.env.PAIRED_BROWSER_EDITOR_HWND } : {}), ...(process.env.PAIRED_BROWSER_PROFILE_ID ? { profileId: process.env.PAIRED_BROWSER_PROFILE_ID } : {}), ...(process.env.PAIRED_BROWSER_WINDOW_ID ? { windowId: Number(process.env.PAIRED_BROWSER_WINDOW_ID) } : {}) };
    const result = await rpc('session.start', params);
    activeSession = result.sessionId;
    return activeSession;
  })().finally(() => { startingSession = null; });
  return startingSession;
}
async function action(method, args = {}) { return rpc(method, { ...args, sessionId: await sessionId() }); }
tool('browser_status', 'Read native editor/Edge desktop pairings and bridge registration. Does not open tabs or focus windows.', {}, async () => text(await rpc('doctor')), true);
tool('browser_session', 'Show this adapter’s session, or end it. Missing/stale pairs fail closed; no browser is launched.', { action: z.enum(['current', 'end']), cleanup: z.boolean().optional() }, async args => {
  if (args.action === 'current') return text({ sessionId: await sessionId(), ...(await rpc('session.list')) });
  if (!activeSession) return text({ ended: false, reason: 'No session created.' });
  const result = await rpc('session.end', { sessionId: activeSession, cleanup: args.cleanup !== false }); activeSession = null; return text(result);
});
tool('browser_open', 'Open a new owned tab in the verified paired Edge window. Background by default. Never focuses or resizes the window.', { url: z.string(), background: z.boolean().optional() }, async args => text(await action('page.open', args)));
tool('browser_tabs', 'List only this session’s owned and explicitly borrowed pages.', {}, async () => text(await action('page.list')), true);
tool('browser_adopt', 'Explicitly borrow an existing tab in the paired window. Requires an exclusive lease. Borrowed tabs are never closed on cleanup.', { tabId: z.number().int() }, async args => text(await action('page.adopt', args)));
tool('browser_snapshot', 'Read the owned page DOM snapshot. No global active tab fallback.', page, async args => text(await action('page.snapshot', args)), true);
tool('browser_evaluate', 'Evaluate a JavaScript expression in this owned page. Mutating expressions are not retried. Scripts are powerful; do not use them to bypass window/session routing.', { ...page, expression: z.string() }, async args => text(await action('page.evaluate', args)));
tool('browser_click', 'Click a CSS-selected element using synthetic DOM events.', { ...page, selector: z.string() }, async args => text(await action('page.click', args)));
tool('browser_fill', 'Fill a CSS-selected input with framework-aware synthetic DOM events. Never blindly repeats input.', { ...page, selector: z.string(), value: z.string() }, async args => text(await action('page.fill', args)));
tool('browser_select', 'Select an option by value using synthetic DOM events.', { ...page, selector: z.string(), value: z.string() }, async args => text(await action('page.select', args)));
tool('browser_screenshot', 'Capture target-bound page PNG; never raise/restore/resize windows. Optional activate explicitly activates only this tab. Image is returned inline.', { ...page, activate: z.boolean().optional() }, async args => {
  const response = await action('page.screenshot', args);
  const image = response.result;
  if (typeof image?.data !== 'string' || image.mimeType !== 'image/png') return text(response);
  return { content: [{ type: 'text', text: JSON.stringify({ page: response.page, mimeType: image.mimeType }) }, { type: 'image', data: image.data, mimeType: image.mimeType }] };
});
tool('browser_close', 'Close an owned page. Borrowed pages are released without closing the user’s tab.', page, async args => text(await action('page.close', args)));
tool('browser_pin', 'Preserve an owned deliverable tab when ending the session.', { ...page, pinned: z.boolean().optional() }, async args => text(await action('page.pin', args)));
tool('browser_activate', 'Explicitly activate the owned TAB within its paired window. Does not focus the window or switch desktops.', page, async args => text(await action('page.activate', args)));
tool('browser_console', 'Read collected console events for this page. Collection begins when the debugger attaches; historical events are not guaranteed.', page, async args => text(await action('page.console', args)), true);
tool('browser_network', 'Read collected network events for this page. Collection begins when enabled; historical events are not guaranteed.', page, async args => text(await action('page.network', args)), true);
tool('browser_dialog', 'Inspect or handle an existing page JavaScript dialog through CDP. Does not arm future dialogs.', { ...page, accept: z.boolean().optional(), promptText: z.string().optional() }, async args => text(await action('page.dialog', args)));
await server.connect(new StdioServerTransport());
// Adapter shutdown intentionally does not close tabs: pinned deliverables and a temporary
// client disconnect must survive. Session end is explicit; broker restart invalidates handles.

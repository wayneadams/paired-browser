#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpc } from './transport.js';
import { startBroker } from './broker.js';
import { errorObject, fail } from './errors.js';
import { requireCaptureOptions } from './capture-options.js';
import { renderOwnedDocument } from './document-renderer.js';
import { reloadOwnedExtension } from './extension-reload.js';
export function parse(argv) {
  const options = {}, words = [];
  const booleans = new Set(['background', 'foreground', 'no-cleanup', 'no-launch', 'unpin', 'help', 'activate', 'ctrl', 'alt', 'shift', 'meta', 'clear', 'uncheck', 'hidden', 'focus-emulation', 'full-page', 'inspect']);
  const valued = new Set(['session', 'page', 'workspace', 'editor-hwnd', 'profile', 'edge-profile', 'window', 'label', 'output', 'json', 'timeout', 'mode', 'frame', 'selector', 'text', 'text-gone', 'code', 'x', 'y', 'delta-x', 'delta-y', 'steps', 'container', 'max-rows', 'stable-rounds', 'scroll-step', 'event', 'since', 'ready-state', 'tab', 'filename', 'expected-version']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { words.push(arg); continue; }
    const [key, ...parts] = arg.slice(2).split('=');
    if (booleans.has(key)) { if (parts.length) fail('INVALID_ARGUMENT', `--${key} does not take a value.`); options[key] = true; continue; }
    if (!valued.has(key)) fail('INVALID_ARGUMENT', `Unknown option --${key}.`);
    const value = parts.length ? parts.join('=') : argv[++i];
    if (value === undefined || value.startsWith('--')) fail('INVALID_ARGUMENT', `--${key} requires a value.`);
    options[key] = value;
  }
  return { words, options };
}
const HELP = `Paired Browser — paired Edge or one-shot launch, explicit workspace route

  node src/cli.js broker
  node src/cli.js doctor
  node src/cli.js session start --workspace <host-workspace> [--editor-hwnd <HWND>] [--profile <UUID>] [--window <ID>] [--edge-profile <name>] [--no-launch]
  node src/cli.js session list
  node src/cli.js session end --session <UUID> [--no-cleanup]
  node src/cli.js open <URL> --session <UUID> [--foreground]
  node src/cli.js tabs|snapshot|screenshot|console|network --session <UUID> [--page <UUID>]
  node src/cli.js render-document --session <UUID> [--page <UUID>] [--selector <CSS>|--full-page] [--output <workspace.png>] [--timeout 30000]
  node src/cli.js click <selector> --session <UUID>
  node src/cli.js fill <selector> <value> --session <UUID>
  node src/cli.js select <selector> <value> --session <UUID>
  node src/cli.js evaluate <expression> --session <UUID>
  node src/cli.js adopt <tabId> --session <UUID>
  node src/cli.js close|pin|activate --session <UUID> [--page <UUID>]
  node src/cli.js click <selector> --mode cdp --activate --session <UUID>
  node src/cli.js type <selector> <text> [--clear] [--activate] --session <UUID>
  node src/cli.js press-key <key>|hover <selector>|double-click <selector>|right-click <selector> [--activate] --session <UUID>
  node src/cli.js scroll --y 500 [--selector <container>] --session <UUID>
  node src/cli.js drag <source-selector> <target-selector> [--activate] --session <UUID>
  node src/cli.js set-date <selector> <YYYY-MM-DD>|select-option <selector> <value>|combobox <selector> <value>|check <selector> [--uncheck] --session <UUID>
  node src/cli.js navigate <URL>|back|reload|frames --session <UUID>
  node src/cli.js frame-evaluate <expression> --frame <CDP-ID> --session <UUID>
  node src/cli.js wait [selector] [--text <text>] [--ready-state complete] --session <UUID>
  node src/cli.js wait-network [URL-substring] [--since wait] --session <UUID>
  node src/cli.js extract-list <row-selector> [--max-rows 500] --session <UUID>
  node src/cli.js new-tab [--tab <tabId>]|switch --page <pageId> --session <UUID>
  node src/cli.js upload <absolute-file>... [--selector <input>] --session <UUID>
  node src/cli.js drop-file <selector> <absolute-file>... [--activate] --session <UUID>
  node src/cli.js download <URL> [--filename <relative-name>]|downloads|download-status <handle> --session <UUID>
  node src/cli.js rpc <method> --json <JSON-object>
  node src/cli.js reload-extension <extensionId> --session <UUID> --page <extensions-page> [--expected-version <version>] [--inspect]

Commands return JSON. Environment: PAIRED_BROWSER_SESSION, PAIRED_BROWSER_WORKSPACE,
PAIRED_BROWSER_PIPE, PAIRED_BROWSER_TOKEN, PAIRED_BROWSER_NATIVE.
--foreground activates a TAB in its paired window; it never focuses the window.
Screenshot stays in JSON unless --output is explicitly supplied.
render-document explicitly reloads a static document in temporary headless Edge.
It matches the owned tab's viewport but does not copy cookies or live state.
No extension installation, registry change, or global MCP configuration is automatic.
`;
export async function main(argv = process.argv.slice(2)) {
  const { words, options: o } = parse(argv);
  const command = words[0];
  if (o.help || !command || command === 'help') { process.stdout.write(HELP); return; }
  if (command === 'broker') {
    const broker = await startBroker();
    process.stderr.write(`Paired Browser broker listening on ${broker.state.pipe}\n`);
    let stopping = false;
    const stop = async () => { if (stopping) return; stopping = true; await broker.close(); process.exitCode = 0; };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    return;
  }
  let method;
  let params = { sessionId: o.session || process.env.PAIRED_BROWSER_SESSION, ...(o.page ? { pageId: o.page } : {}), ...(o.frame ? { frameId: o.frame } : {}), ...(o.activate ? { activate: true } : {}) };
  const integer = (value, name) => { const n = Number(value); if (!Number.isSafeInteger(n) || n < 0) fail('INVALID_ARGUMENT', `${name} must be a nonnegative integer.`); return n; };
  const finite = (value, name) => { const n = Number(value); if (!Number.isFinite(n)) fail('INVALID_ARGUMENT', `${name} must be finite.`); return n; };
  const applyModifiers = () => { for (const key of ['ctrl', 'alt', 'shift', 'meta']) if (o[key]) params[key] = true; };
  if (command === 'reload-extension') {
    const result = await reloadOwnedExtension({ ...params, extensionId: words[1], expectedVersion: o['expected-version'], inspect: !!o.inspect }, { rpc });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  if (command === 'render-document') {
    const allowed = new Set(['session', 'page', 'selector', 'full-page', 'output', 'timeout']);
    if (words.length !== 1 || Object.keys(o).some(key => !allowed.has(key))) fail('INVALID_ARGUMENT', 'render-document accepts only --session, --page, --selector, --full-page, --output, and --timeout. It never activates the paired tab.');
    const result = await renderOwnedDocument({ sessionId: params.sessionId, ...(o.page ? { pageId: o.page } : {}), ...(o.selector === undefined ? {} : { selector: o.selector }), ...(o['full-page'] ? { fullPage: true } : {}), ...(o.output === undefined ? {} : { path: o.output }), ...(o.timeout === undefined ? {} : { timeout: integer(o.timeout, 'timeout') }) }, { rpc });
    if (o.output !== undefined) delete result.result.data;
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  switch (command) {
    case 'doctor': method = 'doctor'; params = {}; break;
    case 'session':
      method = `session.${words[1]}`;
      if (!['start', 'list', 'end'].includes(words[1])) fail('INVALID_ARGUMENT', 'session requires start, list, or end.');
      if (words[1] === 'start') params = { workspace: o.workspace || process.env.PAIRED_BROWSER_WORKSPACE || process.cwd(), ...((o['editor-hwnd'] || process.env.PAIRED_BROWSER_EDITOR_HWND) ? { editorHwnd: o['editor-hwnd'] || process.env.PAIRED_BROWSER_EDITOR_HWND } : {}), ...(o.profile ? { profileId: o.profile } : {}), ...(o.window ? { windowId: integer(o.window, 'window') } : {}), ...(o.label ? { label: o.label } : {}), launch: !o['no-launch'], ...((o['edge-profile'] || process.env.PAIRED_BROWSER_EDGE_PROFILE_DIRECTORY) ? { edgeProfileDirectory: o['edge-profile'] || process.env.PAIRED_BROWSER_EDGE_PROFILE_DIRECTORY } : {}) };
      if (words[1] === 'end') params.cleanup = !o['no-cleanup'];
      break;
    case 'open': method = 'page.open'; params.url = words[1]; params.background = !o.foreground; break;
    case 'tabs': method = 'page.list'; break;
    case 'snapshot': case 'console': case 'network': case 'screenshot': case 'close': case 'activate': method = `page.${command}`; if(command==='screenshot'){if(o.timeout)params.timeout=integer(o.timeout,'timeout');if(o['focus-emulation'])params.focusEmulation=true;} break;
    case 'pin': method = 'page.pin'; params.pinned = !o.unpin; break;
    case 'adopt': method = 'page.adopt'; params.tabId = integer(words[1], 'tabId'); break;
    case 'evaluate': case 'eval': method = 'page.evaluate'; params.expression = words[1]; if (!params.expression) fail('INVALID_ARGUMENT', 'evaluate requires an expression.'); break;
    case 'click': if (o.mode && !['dom', 'cdp'].includes(o.mode)) fail('INVALID_ARGUMENT', '--mode must be dom or cdp.'); method = o.mode === 'cdp' ? 'page.pointer_click' : 'page.click'; params.selector = words[1]; if (!params.selector) fail('INVALID_ARGUMENT', 'click requires a selector.'); applyModifiers(); break;
    case 'fill': case 'select': method = `page.${command}`; params.selector = words[1]; params.value = words[2]; if (!params.selector || params.value === undefined) fail('INVALID_ARGUMENT', `${command} requires selector and value.`); break;
    case 'type': method = 'page.type_text'; params.selector = words[1]; params.text = words[2]; params.clear = !!o.clear; if (!params.selector || params.text === undefined) fail('INVALID_ARGUMENT', 'type requires selector and text.'); break;
    case 'press-key': method = 'page.press_key'; params.key = words[1]; if (!params.key) fail('INVALID_ARGUMENT', 'press-key requires a key.'); if (o.code) params.code = o.code; applyModifiers(); break;
    case 'hover': case 'double-click': case 'right-click': method = `page.${command.replace('-', '_')}`; params.selector = words[1]; if (!params.selector) fail('INVALID_ARGUMENT', `${command} requires selector.`); applyModifiers(); break;
    case 'drag': method = 'page.drag'; params.startSelector = words[1]; params.endSelector = words[2]; if (!params.startSelector || !params.endSelector) fail('INVALID_ARGUMENT', 'drag requires two selectors.'); if (o.steps) params.steps = integer(o.steps, 'steps'); applyModifiers(); break;
    case 'drop-data': method = 'page.drop_data'; params.selector = words[1]; if (!params.selector) fail('INVALID_ARGUMENT', 'drop-data requires a selector.'); try { params.data = JSON.parse(o.json || '{}'); } catch { fail('INVALID_ARGUMENT', '--json must contain MIME text values.'); } break;
    case 'scroll': method = 'page.scroll'; if (o.selector) params.selector = o.selector; for (const [key, arg] of [['x', 'x'], ['y', 'y'], ['delta-x', 'deltaX'], ['delta-y', 'deltaY']]) if (o[key] !== undefined) params[arg] = finite(o[key], key); break;
    case 'set-date': method = 'page.set_date'; params.selector = words[1]; params.date = words[2]; if (!params.selector || !params.date) fail('INVALID_ARGUMENT', 'set-date requires selector and ISO date.'); break;
    case 'select-option': case 'combobox': method = command === 'combobox' ? 'page.set_combobox' : 'page.select_option'; params.selector = words[1]; if (!params.selector || words[2] === undefined) fail('INVALID_ARGUMENT', `${command} requires selector and value(s).`); if (words.length > 3) params.values = words.slice(2); else params.value = words[2]; break;
    case 'check': method = 'page.check'; params.selector = words[1]; params.checked = !o.uncheck; if (!params.selector) fail('INVALID_ARGUMENT', 'check requires selector.'); break;
    case 'navigate': method = 'page.navigate'; params.url = words[1]; break;
    case 'back': case 'reload': case 'frames': case 'downloads': method = `page.${command}`; break;
    case 'frame-evaluate': method = 'page.frame_evaluate'; params.expression = words[1]; if (!params.expression || !params.frameId) fail('INVALID_ARGUMENT', 'frame-evaluate requires expression and --frame.'); break;
    case 'wait': method = 'page.wait'; if (words[1] || o.selector) params.selector = words[1] || o.selector; if (o.text !== undefined) params.text = o.text; if (o['text-gone'] !== undefined) params.textGone = o['text-gone']; if (o.hidden) params.visible = false; if (o['ready-state']) params.readyState = o['ready-state']; break;
    case 'wait-network': method = 'page.wait_network'; params.urlPattern = words[1] || ''; if (o.event) params.event = o.event; if (o.since) params.since = ['wait', 'existing'].includes(o.since) ? o.since : finite(o.since, 'since'); break;
    case 'extract-list': method = 'page.extract_list'; params.selector = words[1]; if (!params.selector) fail('INVALID_ARGUMENT', 'extract-list requires a row selector.'); if (o.container) params.container = o.container; for (const [key, arg] of [['max-rows', 'maxRows'], ['stable-rounds', 'stableRounds'], ['scroll-step', 'scrollStep']]) if (o[key] !== undefined) params[arg] = finite(o[key], key); break;
    case 'new-tab': method = 'page.new_tab'; if (o.tab) params.tabId = integer(o.tab, 'tab'); break;
    case 'switch': method = 'page.switch'; if (!params.pageId) fail('INVALID_ARGUMENT', 'switch requires --page.'); break;
    case 'upload': method = 'page.upload_file'; params.files = words.slice(1); if (o.selector) params.selector = o.selector; break;
    case 'drop-file': method = 'page.drop_file'; params.selector = words[1]; params.files = words.slice(2); if (!params.selector) fail('INVALID_ARGUMENT', 'drop-file requires selector and file(s).'); break;
    case 'download': method = 'page.download'; params.url = words[1]; if (o.filename) params.filename = o.filename; break;
    case 'download-status': method = 'page.download_status'; params.downloadId = words[1]; if (!params.downloadId) fail('INVALID_ARGUMENT', 'download-status requires a handle.'); break;
    case 'rpc': method = words[1]; try { params = JSON.parse(o.json || '{}'); } catch { fail('INVALID_ARGUMENT', '--json must contain valid JSON.'); } if (!params || Array.isArray(params) || typeof params !== 'object') fail('INVALID_ARGUMENT', '--json must be an object.'); break;
    default: fail('INVALID_ARGUMENT', `Unknown command ${command}. Run --help.`);
  }
  if (o.timeout && ['wait', 'wait-network', 'extract-list', 'set-date', 'select-option', 'combobox', 'check'].includes(command)) params.timeout = integer(o.timeout, 'timeout');
  if(command==='screenshot'&&(params.timeout!==undefined||params.focusEmulation===true))await requireCaptureOptions(params.sessionId,rpc);
  const result = await rpc(method, params, { timeout: o.timeout ? integer(o.timeout, 'timeout') + 10000 : undefined });
  if (command === 'screenshot' && o.output) {
    const image = result.result || result;
    if (typeof image.data !== 'string' || image.mimeType !== 'image/png') fail('INVALID_IMAGE', 'Broker did not return a PNG screenshot.');
    await fs.writeFile(path.resolve(o.output), Buffer.from(image.data, 'base64'), { flag: 'wx' });
    delete image.data;
    image.output = path.resolve(o.output);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write(JSON.stringify({ error: errorObject(error) }) + '\n'); process.exitCode = 1; });

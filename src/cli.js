#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpc } from './transport.js';
import { startBroker } from './broker.js';
import { errorObject, fail } from './errors.js';
export function parse(argv) {
  const options = {}, words = [];
  const booleans = new Set(['background', 'foreground', 'no-cleanup', 'unpin', 'help', 'activate']);
  const valued = new Set(['session', 'page', 'workspace', 'editor-hwnd', 'profile', 'window', 'label', 'output', 'json', 'timeout']);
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
const HELP = `Paired Browser — existing Edge, explicit workspace route

  node src/cli.js broker
  node src/cli.js doctor
  node src/cli.js session start --workspace <host-workspace> [--editor-hwnd <HWND>] [--profile <UUID>] [--window <ID>]
  node src/cli.js session list
  node src/cli.js session end --session <UUID> [--no-cleanup]
  node src/cli.js open <URL> --session <UUID> [--foreground]
  node src/cli.js tabs|snapshot|screenshot|console|network --session <UUID> [--page <UUID>]
  node src/cli.js click <selector> --session <UUID>
  node src/cli.js fill <selector> <value> --session <UUID>
  node src/cli.js select <selector> <value> --session <UUID>
  node src/cli.js evaluate <expression> --session <UUID>
  node src/cli.js adopt <tabId> --session <UUID>
  node src/cli.js close|pin|activate --session <UUID> [--page <UUID>]
  node src/cli.js rpc <method> --json <JSON-object>

Commands return JSON. Environment: PAIRED_BROWSER_SESSION, PAIRED_BROWSER_WORKSPACE,
PAIRED_BROWSER_PIPE, PAIRED_BROWSER_TOKEN, PAIRED_BROWSER_NATIVE.
--foreground activates a TAB in its paired window; it never focuses the window.
Screenshot stays in JSON unless --output is explicitly supplied.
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
  let params = { sessionId: o.session || process.env.PAIRED_BROWSER_SESSION, ...(o.page ? { pageId: o.page } : {}), ...(o.activate ? { activate: true } : {}) };
  const integer = (value, name) => { const n = Number(value); if (!Number.isSafeInteger(n) || n < 0) fail('INVALID_ARGUMENT', `${name} must be a nonnegative integer.`); return n; };
  switch (command) {
    case 'doctor': method = 'doctor'; params = {}; break;
    case 'session':
      method = `session.${words[1]}`;
      if (!['start', 'list', 'end'].includes(words[1])) fail('INVALID_ARGUMENT', 'session requires start, list, or end.');
      if (words[1] === 'start') params = { workspace: o.workspace || process.env.PAIRED_BROWSER_WORKSPACE || process.cwd(), ...((o['editor-hwnd'] || process.env.PAIRED_BROWSER_EDITOR_HWND) ? { editorHwnd: o['editor-hwnd'] || process.env.PAIRED_BROWSER_EDITOR_HWND } : {}), ...(o.profile ? { profileId: o.profile } : {}), ...(o.window ? { windowId: integer(o.window, 'window') } : {}), ...(o.label ? { label: o.label } : {}) };
      if (words[1] === 'end') params.cleanup = !o['no-cleanup'];
      break;
    case 'open': method = 'page.open'; params.url = words[1]; params.background = !o.foreground; break;
    case 'tabs': method = 'page.list'; break;
    case 'snapshot': case 'console': case 'network': case 'screenshot': case 'close': case 'activate': method = `page.${command}`; break;
    case 'pin': method = 'page.pin'; params.pinned = !o.unpin; break;
    case 'adopt': method = 'page.adopt'; params.tabId = integer(words[1], 'tabId'); break;
    case 'evaluate': case 'eval': method = 'page.evaluate'; params.expression = words[1]; if (!params.expression) fail('INVALID_ARGUMENT', 'evaluate requires an expression.'); break;
    case 'click': method = 'page.click'; params.selector = words[1]; if (!params.selector) fail('INVALID_ARGUMENT', 'click requires a selector.'); break;
    case 'fill': case 'select': method = `page.${command}`; params.selector = words[1]; params.value = words[2]; if (!params.selector || params.value === undefined) fail('INVALID_ARGUMENT', `${command} requires selector and value.`); break;
    case 'rpc': method = words[1]; try { params = JSON.parse(o.json || '{}'); } catch { fail('INVALID_ARGUMENT', '--json must contain valid JSON.'); } if (!params || Array.isArray(params) || typeof params !== 'object') fail('INVALID_ARGUMENT', '--json must be an object.'); break;
    default: fail('INVALID_ARGUMENT', `Unknown command ${command}. Run --help.`);
  }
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

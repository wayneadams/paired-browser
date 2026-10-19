import { fault } from './core.mjs';
export const FILE_OPERATIONS = new Set(['upload_file', 'drop_file', 'download', 'downloads', 'download_status']);
const downloads = new Map();
const basename = file => file.split(/[\\/]/).at(-1);
function fileMetadata(selector) {
  const nodes = document.querySelectorAll(selector);
  if (nodes.length !== 1) throw new Error('File selector must match exactly one element.');
  const input = nodes[0];
  if (!(input instanceof HTMLInputElement) || input.type !== 'file' || input.disabled) throw new Error('Target is not an enabled file input.');
  return { multiple: input.multiple, files: Array.from(input.files || []).map(file => ({ name: file.name, size: file.size, type: file.type })) };
}
function findDropInput(selector) {
  const nodes = document.querySelectorAll(selector);
  if (nodes.length !== 1) throw new Error('Drop selector must match exactly one element.');
  let target = nodes[0], input;
  for (let depth = 0; target && depth <= 2; depth++, target = target.parentElement) {
    const candidates = target.matches('input[type=file]') ? [target] : Array.from(target.querySelectorAll('input[type=file]'));
    if (candidates.length > 1) throw new Error('Drop target has ambiguous file inputs; select an input explicitly.');
    if (candidates.length === 1) { input = candidates[0]; break; }
  }
  if (!input) return { selector: null };
  const parts = [];
  while (input && input.nodeType === 1) {
    const siblings = input.parentElement ? Array.from(input.parentElement.children).filter(other => other.tagName === input.tagName) : [input];
    parts.unshift(input.tagName.toLowerCase() + ':nth-of-type(' + (siblings.indexOf(input) + 1) + ')');
    input = input.parentElement;
  }
  return { selector: parts.join(' > ') };
}
function dropPoint(selector) {
  const nodes = document.querySelectorAll(selector);
  if (nodes.length !== 1) throw new Error('File chooser target must be unique.');
  const element = nodes[0], r = element.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0 || r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) throw new Error('File chooser target must already be visible in the viewport.');
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}
async function upload(selector, args, ctx) {
  const before = await ctx.runDOM(fileMetadata, selector, args.frameId);
  if (!before.multiple && args.files.length !== 1) throw fault('INVALID_FILES', 'Single-file input cannot accept multiple files.');
  const node = await ctx.resolveNode(selector, args.frameId);
  if (node.nodeName !== 'INPUT') throw fault('INPUT_DENIED', 'Resolved upload node is not an input.');
  await ctx.checked();
  await ctx.cdp('DOM.setFileInputFiles', { files: args.files, backendNodeId: node.backendNodeId });
  await ctx.checked();
  const after = await ctx.runDOM(fileMetadata, selector, args.frameId);
  const expected = args.files.map(basename);
  const actual = after.files.map(file => file.name);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw fault('FILE_NOT_ATTACHED', 'Browser file input did not retain all requested files. The operation was not repeated.');
  return { files: after.files, input: 'CDP file assignment', trusted: true, method: 'file-input' };
}
async function chooser(args, ctx) {
  if (args.frameId) throw fault('FRAME_UNSUPPORTED', 'Native chooser interception currently supports only the top frame.');
  if (!(await ctx.checked()).active) throw fault('FOREGROUND_REQUIRED', 'File chooser click requires the owned tab to be active. Pass activate:true explicitly.');
  const point = await ctx.runDOM(dropPoint, args.selector);
  const state = await ctx.debuggerState();
  state.fileChoosers ||= [];
  const previousEvents = new Set(state.fileChoosers);
  await ctx.cdp('Page.setInterceptFileChooserDialog', { enabled: true });
  try {
    if (!(await ctx.checked()).active) throw fault('FOREGROUND_REQUIRED', 'Target became inactive before chooser input. No click was sent.');
    await ctx.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...point });
    if (!(await ctx.checked()).active) throw fault('FOREGROUND_REQUIRED', 'Target became inactive after chooser press. No release or second click was sent.');
    await ctx.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...point });
    const deadline = Date.now() + 4000;
    let event;
    while (Date.now() < deadline) {
      await ctx.checked();
      event = state.fileChoosers.find(value => !previousEvents.has(value) && Number.isInteger(value.backendNodeId));
      if (event) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!event) throw fault('FILE_CHOOSER_UNAVAILABLE', 'Target did not open an interceptable page file chooser. No click was repeated.');
    if (event.mode === 'selectSingle' && args.files.length !== 1) throw fault('INVALID_FILES', 'Chooser only accepts one file.');
    await ctx.checked();
    await ctx.cdp('DOM.setFileInputFiles', { files: args.files, backendNodeId: event.backendNodeId });
    const resolved = await ctx.cdp('DOM.resolveNode', { backendNodeId: event.backendNodeId });
    if (!resolved.object?.objectId) throw fault('FILE_NOT_ATTACHED', 'Chooser input could not be measured. No operation was repeated.');
    let measured;
    try { measured = await ctx.cdp('Runtime.callFunctionOn', { objectId: resolved.object.objectId, functionDeclaration: 'function(){return Array.from(this.files||[]).map(f=>({name:f.name,size:f.size,type:f.type}));}', returnByValue: true }); }
    finally { await ctx.cdp('Runtime.releaseObject', { objectId: resolved.object.objectId }).catch(() => {}); }
    if (measured.exceptionDetails) throw fault('FILE_NOT_ATTACHED', 'Could not measure chooser attachment. Do not blindly repeat.');
    const files = measured.result?.value || [];
    if (JSON.stringify(files.map(f => f.name)) !== JSON.stringify(args.files.map(basename))) throw fault('FILE_NOT_ATTACHED', 'Chooser did not retain the requested files.');
    return { files, input: 'CDP file chooser interception', trusted: true, method: 'intercepted-chooser' };
  } finally { await ctx.cdp('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {}); }
}
export async function dispatchFile(operation, args, ctx) {
  await ctx.checked();
  if (operation === 'upload_file' || operation === 'drop_file') {
    if (args.authorization?.uploadValidated !== true || !Array.isArray(args.files) || !args.files.length || args.files.some(f => typeof f !== 'string')) throw fault('FILE_NOT_AUTHORIZED', 'Broker-validated workspace file paths are required.');
    let selector = args.selector || 'input[type=file]';
    if (operation === 'drop_file') {
      if (typeof args.selector !== 'string' || !args.selector) throw fault('INVALID_ARGUMENT', 'A drop target selector is required.');
      const detected = await ctx.runDOM(findDropInput, args.selector, args.frameId);
      if (!detected.selector) return chooser(args, ctx);
      selector = detected.selector;
    }
    return upload(selector, args, ctx);
  }
  const owner = args.authorization?.sessionId;
  if (!owner) throw fault('NOT_OWNED', 'A session identity is required.');
  if (operation === 'download') {
    let url; try { url = new URL(args.url); } catch { throw fault('INVALID_URL', 'Download URL is invalid.'); }
    if (!['http:', 'https:'].includes(url.protocol)) throw fault('URL_DENIED', 'Explicit downloads accept only HTTP(S) URLs.');
    const options = { url: url.href, saveAs: false, conflictAction: 'uniquify' };
    if (args.filename !== undefined) {
      if (typeof args.filename !== 'string' || !args.filename || /[\x00-\x1f:*?"<>|]/.test(args.filename) || /^[\\/]/.test(args.filename) || args.filename.split(/[\\/]/).some(p => !p || p === '.' || p === '..')) throw fault('INVALID_FILENAME', 'Download path must be relative and cannot traverse directories.');
      options.filename = args.filename;
    }
    await ctx.checked();
    const downloadId = await ctx.chrome.downloads.download(options);
    if (!Number.isInteger(downloadId)) throw fault('DOWNLOAD_UNAVAILABLE', 'Browser did not return a download identifier.');
    downloads.set(`${owner}:${downloadId}`, { downloadId, url: url.href, startedAt: Date.now() });
    return { downloadId, url: url.href, destination: 'browser Downloads directory', started: true };
  }
  let records = [...downloads.entries()].filter(([key]) => key.startsWith(owner + ':')).map(([, value]) => value);
  if (operation === 'download_status') {
    if (!Number.isInteger(args.downloadId)) throw fault('INVALID_ARGUMENT', 'A broker-resolved download ID is required.');
    records = records.filter(record => record.downloadId === args.downloadId);
    if (!records.length) throw fault('DOWNLOAD_NOT_OWNED', 'Download was not initiated by this session.');
  } else if (operation !== 'downloads') throw fault('UNKNOWN_OPERATION', operation);
  const results = [];
  for (const record of records) {
    await ctx.checked();
    const items = await ctx.chrome.downloads.search({ id: record.downloadId });
    const item = items.find(value => value.id === record.downloadId);
    results.push({ ...record, state: item?.state || 'missing', filename: item?.filename, bytesReceived: item?.bytesReceived, totalBytes: item?.totalBytes, error: item?.error, exists: item?.exists });
  }
  return { downloads: results };
}

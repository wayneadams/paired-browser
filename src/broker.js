import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { Router } from './router.js';
import { discoverWindows } from './native.js';
import { launchEdgeWindow } from './launcher.js';
import { authorized, createState, persistState } from './config.js';
import { attachJsonLines, sendJson, MAX_LINE_BYTES } from './transport.js';
import { BrowserError, errorObject } from './errors.js';
function pairingTimeout(env = process.env) {
  const value = Number(env.PAIRED_BROWSER_PAIRING_TIMEOUT_MS);
  return Number.isInteger(value) && value >= 1000 && value <= 60000 ? value : 15000;
}
function launchTimeout(env = process.env) {
  const value = Number(env.PAIRED_BROWSER_LAUNCH_TIMEOUT_MS);
  return Number.isInteger(value) && value >= 1000 && value <= 30000 ? value : 15000;
}
export async function startBroker(options = {}) {
  const state = options.state || await createState(process.env, false);
  const router = options.router || new Router({
    discover: options.discover || discoverWindows,
    launchEdge: options.launchEdge || launchEdgeWindow,
    autoLaunch: options.autoLaunch ?? process.env.PAIRED_BROWSER_AUTO_LAUNCH !== '0',
    launchTimeout: options.launchTimeout ?? launchTimeout(),
    pairingTimeout: options.pairingTimeout ?? pairingTimeout(),
    edgeProfileDirectory: options.edgeProfileDirectory ?? process.env.PAIRED_BROWSER_EDGE_PROFILE_DIRECTORY,
  });
  const clients = new Set();
  const server = net.createServer(socket => {
    clients.add(socket);
    let ownedBridge = null;
    const pending = new Map();
    const chunks = new Map();
    function dispatch(windowId, operation, args) {
      const id = randomUUID();
      const command = { version: 1, kind: 'command', id, windowId, operation, args, deadline: Date.now() + router.commandTimeout };
      if (Buffer.byteLength(JSON.stringify(command)) > 1024 * 1024 - 4096) return Promise.reject(new BrowserError('MESSAGE_TOO_LARGE', 'Control command exceeds the native messaging limit. No operation was dispatched.'));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); chunks.delete(id); reject(new BrowserError('EXTENSION_TIMEOUT', `${operation} timed out; its effect may have occurred. Do not automatically repeat it.`)); }, router.commandTimeout);
        pending.set(id, { resolve, reject, timer });
        try { sendJson(socket, command); }
        catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
      });
    }
    function finish(message) {
      const item = pending.get(message.id);
      if (!item) return;
      clearTimeout(item.timer); pending.delete(message.id); chunks.delete(message.id);
      if (message.error) item.reject(new BrowserError(message.error.code || 'EXTENSION_ERROR', message.error.message || 'Extension error', message.error.details));
      else item.resolve(message.result);
    }
    async function receive(message) {
      if (!message || typeof message !== 'object') throw new BrowserError('INVALID_MESSAGE', 'Expected a JSON object.');
      if (!authorized(message.auth, state.token)) throw new BrowserError('UNAUTHORIZED', 'Invalid broker authentication.');
      if (message.kind) {
        if (message.version !== 1) throw new BrowserError('PROTOCOL_VERSION', 'Unsupported bridge protocol.');
        const origin = message.native?.origin;
        if (typeof origin !== 'string' || !/^chrome-extension:\/\/[a-p]{32}\/?$/.test(origin)) throw new BrowserError('INVALID_EXTENSION_ORIGIN', 'Native host caller origin is not an extension.');
        if (process.env.PAIRED_BROWSER_EXTENSION_ID && origin !== `chrome-extension://${process.env.PAIRED_BROWSER_EXTENSION_ID}/`) throw new BrowserError('INVALID_EXTENSION_ORIGIN', 'Caller does not match configured extension ID.');
        if (message.kind === 'hello') {
          if (ownedBridge) throw new BrowserError('INVALID_MESSAGE', 'Connection already has a bridge.');
          ownedBridge = router.registerBridge(message, dispatch, socket);
          sendJson(socket, { version: 1, kind: 'hello.ack' }); return;
        }
        if (message.kind === 'map') {
          const mapped = await router.map(message);
          sendJson(socket, { version: 1, kind: 'map.ack', ok: true, windowId: mapped.windowId }); return;
        }
        if (!ownedBridge || message.bridgeId !== ownedBridge.bridgeId || message.epoch !== ownedBridge.epoch || message.profileId !== ownedBridge.profileId) throw new BrowserError('BRIDGE_STALE', 'Message is not from this connection bridge.');
        if (message.kind === 'inventory') { router.inventory(message); sendJson(socket, { version: 1, kind: 'inventory.ack', id: message.id }); return; }
        if (message.kind === 'result') { finish(message); return; }
        if (message.kind === 'chunk') {
          if (!pending.has(message.id)) return;
          if (!Number.isInteger(message.total) || message.total < 1 || message.total > 128 || !Number.isInteger(message.index) || message.index < 0 || message.index >= message.total || typeof message.data !== 'string' || Buffer.byteLength(message.data) > 256 * 1024) throw new BrowserError('INVALID_CHUNK', 'Invalid result chunk.');
          let group = chunks.get(message.id);
          if (!group) { group = { total: message.total, pieces: new Map(), bytes: 0 }; chunks.set(message.id, group); }
          if (group.total !== message.total || group.pieces.has(message.index)) throw new BrowserError('INVALID_CHUNK', 'Inconsistent or duplicate chunk.');
          group.pieces.set(message.index, message.data); group.bytes += Buffer.byteLength(message.data);
          if (group.bytes > MAX_LINE_BYTES) throw new BrowserError('MESSAGE_TOO_LARGE', 'Chunked result exceeds transport limit.');
          if (group.pieces.size === group.total) {
            const text = Array.from({ length: group.total }, (_, i) => group.pieces.get(i)).join('');
            const decoded = JSON.parse(text);
            if (decoded.id !== message.id || decoded.kind !== 'result') throw new BrowserError('INVALID_CHUNK', 'Chunked message must be a matching result.');
            finish(decoded);
          }
          return;
        }
        throw new BrowserError('UNKNOWN_MESSAGE', 'Unknown bridge message kind.');
      }
      if (ownedBridge) throw new BrowserError('INVALID_MESSAGE', 'Bridge connections cannot issue adapter RPC.');
      const result = await router.request(message.method, message.params || {});
      sendJson(socket, { id: message.id, result });
    }
    // Preserve inventory-before-map ordering on each pipe connection.
    let sequence = Promise.resolve();
    attachJsonLines(socket, message => {
      sequence = sequence.then(() => receive(message)).catch(error => {
        try { sendJson(socket, message.kind ? { version: 1, kind: 'error', error: errorObject(error) } : { id: message.id, error: errorObject(error) }); } catch {}
        if (['UNAUTHORIZED', 'INVALID_EXTENSION_ORIGIN', 'INVALID_CHUNK'].includes(error.code)) socket.destroy();
      });
    }, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('close', () => {
      clients.delete(socket);
      if (ownedBridge) router.disconnectBridge(ownedBridge.bridgeId, socket);
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new BrowserError('BRIDGE_DISCONNECTED', 'Extension disconnected; operation outcome may be unknown.')); }
      pending.clear(); chunks.clear();
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(state.pipe, () => { server.removeListener('error', reject); resolve(); }); });
  if (!options.state) {
    try { await persistState(state); }
    catch (error) { for (const client of clients) client.destroy(); await new Promise(resolve => server.close(resolve)); throw error; }
  }
  return { server, router, state, close: async () => { for (const client of clients) client.destroy(); await new Promise(resolve => server.close(resolve)); } };
}

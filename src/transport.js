import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { BrowserError } from './errors.js';
import { loadState } from './config.js';
export const MAX_LINE_BYTES = 16 * 1024 * 1024;
export function attachJsonLines(socket, onMessage, onError = () => {}) {
  let pending = Buffer.alloc(0);
  socket.on('data', data => {
    pending = Buffer.concat([pending, data]);
    while (true) {
      const end = pending.indexOf(10);
      if (end < 0) break;
      if (end > MAX_LINE_BYTES) { onError(new BrowserError('MESSAGE_TOO_LARGE', 'Transport message exceeds limit.')); socket.destroy(); return; }
      const line = pending.subarray(0, end).toString('utf8');
      pending = pending.subarray(end + 1);
      if (!line.trim()) continue;
      try { onMessage(JSON.parse(line)); } catch (error) { onError(error); socket.destroy(); return; }
    }
    if (pending.length > MAX_LINE_BYTES) { onError(new BrowserError('MESSAGE_TOO_LARGE', 'Transport message exceeds limit.')); socket.destroy(); }
  });
}
export function sendJson(socket, message) {
  const text = JSON.stringify(message) + '\n';
  if (Buffer.byteLength(text) > MAX_LINE_BYTES) throw new BrowserError('MESSAGE_TOO_LARGE', 'Transport response exceeds limit.');
  if (socket.destroyed) throw new BrowserError('BRIDGE_DISCONNECTED', 'Connection has closed.');
  socket.write(text);
}
export async function rpc(method, params = {}, options = {}) {
  const state = options.state || await loadState();
  const id = randomUUID();
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection(state.pipe);
    const timer = setTimeout(() => finish(new BrowserError('BROKER_TIMEOUT', `Broker did not answer ${method}. Do not automatically retry a mutating operation.`)), options.timeout || 45000);
    let done = false;
    function finish(error, result) { if (done) return; done = true; clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(result); }
    attachJsonLines(socket, message => {
      if (message.id !== id) return;
      if (message.error) finish(new BrowserError(message.error.code, message.error.message, message.error.details));
      else finish(null, message.result);
    }, error => finish(error));
    socket.on('connect', () => sendJson(socket, { id, method, params, auth: state.token }));
    socket.on('error', error => finish(new BrowserError('BROKER_UNAVAILABLE', error.message)));
    socket.on('close', () => { if (!done) finish(new BrowserError('BROKER_DISCONNECTED', 'Broker closed the connection before returning a result.')); });
  });
}

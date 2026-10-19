import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fail } from './errors.js';
const run = promisify(execFile);
export function pipeName(env = process.env) {
  return env.PAIRED_BROWSER_PIPE || `\\\\.\\pipe\\paired-browser-${os.userInfo().username.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}
export function statePath(env = process.env) {
  return path.join(env.PAIRED_BROWSER_STATE_DIR || path.join(env.LOCALAPPDATA || os.homedir(), 'paired-browser'), 'broker.json');
}
export async function loadState(env = process.env) {
  if (env.PAIRED_BROWSER_TOKEN) return { token: env.PAIRED_BROWSER_TOKEN, pipe: pipeName(env) };
  try {
    const state = JSON.parse(await fs.readFile(statePath(env), 'utf8'));
    if (typeof state.token !== 'string' || !state.token || typeof state.pipe !== 'string') throw new Error('Invalid broker state');
    return { ...state, pipe: env.PAIRED_BROWSER_PIPE || state.pipe };
  } catch (error) {
    fail('BROKER_NOT_CONFIGURED', 'Start the local broker first, or set PAIRED_BROWSER_TOKEN and PAIRED_BROWSER_PIPE.', { reason: error.message });
  }
}
export async function createState(env = process.env, persist = true) {
  const file = statePath(env);
  const state = { version: 1, token: env.PAIRED_BROWSER_TOKEN || randomBytes(32).toString('hex'), pipe: pipeName(env) };
  if (!env.PAIRED_BROWSER_TOKEN) {
    // Reuse a token across broker restarts; random session UUIDs are not persisted.
    try { const old = JSON.parse(await fs.readFile(file, 'utf8')); if (typeof old.token === 'string' && old.token.length >= 32) state.token = old.token; } catch {}
  }
  if (persist) await persistState(state, env);
  return state;
}
export async function persistState(state, env = process.env) {
  const file = statePath(env);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  if (process.platform === 'win32') {
    try {
      const { stdout } = await run('whoami.exe', []);
      await run('icacls.exe', [file, '/inheritance:r', '/grant:r', `${stdout.trim()}:F`]);
    } catch (error) {
      await fs.unlink(file).catch(() => {});
      fail('STATE_PERMISSIONS', 'Could not restrict the broker token file to the current Windows user.', { reason: error.message });
    }
  }
}
export function authorized(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(supplied), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

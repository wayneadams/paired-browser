import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fail } from './errors.js';
const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export async function nativeExecutable() {
  const candidates = [process.env.PAIRED_BROWSER_NATIVE, ...['net9.0-windows', 'net8.0-windows', 'net9.0'].map(t => path.join(root, 'native', 'bin', 'Release', t, 'PairedBrowser.Native.exe'))].filter(Boolean);
  for (const file of candidates) { try { await fs.access(file); return file; } catch {} }
  fail('NATIVE_NOT_BUILT', 'Build the native helper with npm run build:native, or set PAIRED_BROWSER_NATIVE.', { candidates });
}
export async function discoverWindows() {
  if (process.platform !== 'win32') fail('WINDOWS_REQUIRED', 'Live desktop pairing requires Windows.');
  const executable = await nativeExecutable();
  try {
    const { stdout } = await exec(executable, ['discover'], { windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    const result = JSON.parse(stdout.replace(/^\uFEFF/, ''));
    if (result.version !== 1 || !Array.isArray(result.windows)) throw new Error('Unsupported native discovery schema');
    return result.windows;
  } catch (error) { fail('NATIVE_DISCOVERY_FAILED', 'Native Windows discovery failed.', { reason: error.message }); }
}

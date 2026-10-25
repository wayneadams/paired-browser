import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nativeExecutable } from './native.js';
import { fail } from './errors.js';

const exec = promisify(execFile);

// The native helper launches only a new Edge window in the existing profile.
// It verifies that the requested editor desktop is current before starting Edge,
// because Windows places new windows on the active desktop and Paired Browser
// never switches desktops or moves another process's window across desktops.
export async function launchEdgeWindow({
  desktopId,
  editorHwnd,
  profileDirectory,
  url = 'about:blank',
  timeoutMs = 15000,
  edgePath,
} = {}) {
  if (typeof desktopId !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(desktopId)) {
    fail('INVALID_LAUNCH_OPTIONS', 'A native virtual desktop GUID is required to launch Edge.');
  }
  if (typeof editorHwnd !== 'string' || !/^[1-9][0-9]*$/.test(editorHwnd)) {
    fail('INVALID_LAUNCH_OPTIONS', 'A decimal editor HWND is required to launch Edge.');
  }
  if (profileDirectory !== undefined && (typeof profileDirectory !== 'string' || !profileDirectory)) {
    fail('INVALID_LAUNCH_OPTIONS', 'edgeProfileDirectory must be a nonempty Edge profile directory name.');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
    fail('INVALID_LAUNCH_OPTIONS', 'Launch timeout must be an integer from 1000 to 60000 ms.');
  }
  const executable = await nativeExecutable();
  const args = [
    'launch-edge',
    `--desktop=${desktopId}`,
    `--editor-hwnd=${editorHwnd}`,
    `--url=${url}`,
    `--timeout-ms=${timeoutMs}`,
    ...(profileDirectory === undefined ? [] : [`--profile-directory=${profileDirectory}`]),
    ...(edgePath === undefined ? [] : [`--edge=${edgePath}`]),
  ];
  let stdout;
  try {
    ({ stdout } = await exec(executable, args, {
      windowsHide: true,
      timeout: timeoutMs + 10000,
      maxBuffer: 1024 * 1024,
    }));
  } catch (error) {
    const text = typeof error.stdout === 'string' ? error.stdout : '';
    const structured = parseResult(text);
    if (structured?.error) throwFromLaunch(structured);
    fail('EDGE_LAUNCH_FAILED', 'The native Edge launch helper did not return a usable result.', {
      reason: error.message,
      ...(text ? { stdout: text.slice(0, 2000) } : {}),
    });
  }
  const result = parseResult(stdout);
  if (!result) {
    fail('EDGE_LAUNCH_FAILED', 'The native Edge launch helper returned invalid JSON.', {
      stdout: String(stdout).slice(0, 2000),
    });
  }
  if (result.version !== 1) fail('EDGE_LAUNCH_FAILED', 'Unsupported native launch result version.');
  if (result.ok !== true) throwFromLaunch(result);
  if (!result.window || typeof result.window.hwnd !== 'string' || !/^[1-9][0-9]*$/.test(result.window.hwnd)) {
    fail('EDGE_LAUNCH_FAILED', 'The native launch result did not identify the new Edge window.');
  }
  return result;
}

function parseResult(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function throwFromLaunch(result) {
  const error = result?.error || {};
  fail(error.code || 'EDGE_LAUNCH_FAILED', error.message || 'Edge could not be launched on the VS Code desktop.', error.details);
}

import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { fail } from './errors.js';
const compare = value => process.platform === 'win32' ? value.toLowerCase() : value;
export async function resolveWorkspaceRoots(workspace, unavailableCode = 'WORKSPACE_UNAVAILABLE') {
  let roots;
  try {
    const stat = await fs.stat(workspace);
    if (stat.isDirectory()) roots = [await fs.realpath(workspace)];
    else if (stat.isFile() && workspace.toLowerCase().endsWith('.code-workspace')) {
      if (stat.size > 1024 * 1024) throw new Error('Saved workspace file exceeds 1 MiB.');
      const errors = [], config = parse(await fs.readFile(workspace, 'utf8'), errors, { allowTrailingComma: true });
      if (errors.length || !Array.isArray(config?.folders) || !config.folders.length || config.folders.length > 1000) throw new Error('Saved workspace must declare bounded folder roots in valid JSONC.');
      roots = [];
      for (const folder of config.folders) {
        let candidate;
        if (typeof folder.path === 'string') candidate = path.resolve(path.dirname(workspace), folder.path);
        else if (typeof folder.uri === 'string' && folder.uri.startsWith('file:')) candidate = fileURLToPath(folder.uri);
        if (!candidate) continue;
        try { if ((await fs.stat(candidate)).isDirectory()) roots.push(await fs.realpath(candidate)); } catch { /* Missing or remote roots are not upload authority. */ }
      }
      roots = [...new Set(roots)];
      if (!roots.length) throw new Error('No existing local folder roots are declared in this saved workspace.');
    }
    else throw new Error('Not a local workspace directory or saved workspace file');
  } catch (error) { fail(unavailableCode, 'Existing local workspace folder roots are required.', { reason: error.message }); }
  return roots;
}
export async function validateUploadFiles(files, workspace) {
  if (!Array.isArray(files) || !files.length || files.length > 50 || files.some(f => typeof f !== 'string' || !path.isAbsolute(f))) fail('INVALID_FILES', 'Provide 1–50 absolute regular-file paths.');
  const roots = await resolveWorkspaceRoots(workspace, 'UPLOAD_WORKSPACE_UNAVAILABLE');
  const validated = [];
  for (const file of files) {
    try {
      const info = await fs.lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) fail('FILE_NOT_ALLOWED', 'Uploads must be regular files, not folders, symlinks, or hardlinks.', { file });
      const canonical = await fs.realpath(file);
      const contained = roots.some(root => {
        const relative = path.relative(compare(root), compare(canonical));
        return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
      });
      if (!contained) fail('FILE_OUTSIDE_WORKSPACE', 'Upload path resolves outside the approved workspace folder roots.', { file, roots });
      if (info.size > 1024 * 1024 * 1024) fail('FILE_TOO_LARGE', 'Individual files above 1 GiB are not accepted by this bridge.', { file });
      validated.push(canonical);
    } catch (error) { if (error.code && error.name === 'BrowserError') throw error; fail('FILE_UNAVAILABLE', 'Upload file could not be validated.', { file, reason: error.message }); }
  }
  if (new Set(validated.map(compare)).size !== validated.length) fail('INVALID_FILES', 'Duplicate upload paths are not allowed.');
  return validated;
}
export function validateDownloadFilename(filename) {
  if (filename === undefined) return undefined;
  if (typeof filename !== 'string' || !filename || filename.length > 240 || /[\x00-\x1f:*?"<>|]/.test(filename) || /^[\\/]/.test(filename)) fail('INVALID_FILENAME', 'Download filename must be a safe path relative to the browser Downloads directory.');
  const parts = filename.replace(/\\/g, '/').split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) fail('INVALID_FILENAME', 'Download path contains a traversal or invalid Windows filename.');
  return parts.join('/');
}

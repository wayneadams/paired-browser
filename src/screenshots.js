import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveWorkspaceRoots, validateDownloadFilename } from './file-policy.js';
import { fail } from './errors.js';
const fold = value => process.platform === 'win32' ? value.toLowerCase() : value;
const contains = (roots, target, includeRoot = false) => roots.some(root => {
  const relative = path.relative(fold(root), fold(target));
  return (!relative && includeRoot) || (!!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
});
export async function prepareScreenshotPath(requested, workspace) {
  if (typeof requested !== 'string' || !requested.trim() || requested.includes('\0')) fail('INVALID_SCREENSHOT_PATH', 'Supply a nonempty PNG file path.');
  const roots = await resolveWorkspaceRoots(workspace);
  const target = path.resolve(roots[0], requested);
  if (!/\.png$/i.test(target)) fail('INVALID_SCREENSHOT_PATH', 'Screenshots are PNG files; the path must end in .png.');
  try { validateDownloadFilename(path.basename(target)); } catch { fail('INVALID_SCREENSHOT_PATH', 'Screenshot filename is not valid.'); }
  if (!contains(roots, target)) fail('SCREENSHOT_OUTSIDE_WORKSPACE', 'Screenshot path must be inside a declared workspace folder root.', { path: target });
  try { validateDownloadFilename(path.relative(roots.find(root => contains([root], target)), target)); }
  catch { fail('INVALID_SCREENSHOT_PATH', 'Screenshot folder or filename is not valid.'); }
  let parent = path.dirname(target);
  const missing = [];
  while (true) {
    if (!contains(roots, parent, true)) fail('WORKSPACE_UNAVAILABLE', 'Screenshot workspace parent disappeared.');
    try {
      if (!(await fs.stat(parent)).isDirectory()) fail('INVALID_SCREENSHOT_PATH', 'Screenshot parent must be a directory.');
      const canonical = await fs.realpath(parent);
      if (!contains(roots, canonical, true)) fail('SCREENSHOT_OUTSIDE_WORKSPACE', 'Screenshot parent resolves outside the workspace.', { path: target });
      const output = path.join(canonical, ...missing, path.basename(target));
      try { await fs.lstat(output); fail('SCREENSHOT_EXISTS', 'Existing screenshot files are never overwritten. Choose another path.', { path: output }); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return { roots, ancestor: canonical, missing, filename: path.basename(target), path: output };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing.unshift(path.basename(parent)); parent = path.dirname(parent);
    }
  }
}
export async function saveScreenshot(image, target) {
  if (image?.mimeType !== 'image/png' || typeof image.data !== 'string') fail('INVALID_SCREENSHOT', 'Browser did not return a PNG screenshot.');
  const png = Buffer.from(image.data, 'base64');
  if (png.length < 24 || png.subarray(0,8).toString('hex') !== '89504e470d0a1a0a' || png.toString('ascii',12,16) !== 'IHDR' || png.toString('ascii',png.length-8,png.length-4) !== 'IEND') fail('INVALID_SCREENSHOT', 'Returned image is not a complete PNG. No file was written.');
  let parent = target.ancestor;
  try {
    for (const name of target.missing) {
      parent = await fs.realpath(parent);
      if (!contains(target.roots, parent, true)) fail('SCREENSHOT_OUTSIDE_WORKSPACE', 'Screenshot parent changed outside the workspace.');
      const next = path.join(parent, name);
      try { await fs.mkdir(next); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      parent = next;
    }
    parent = await fs.realpath(parent);
    if (!contains(target.roots, parent, true)) fail('SCREENSHOT_OUTSIDE_WORKSPACE', 'Screenshot parent changed outside the workspace.');
    const output = path.join(parent, target.filename);
    await fs.writeFile(output, png, { flag: 'wx' });
    return { savedPath: output, bytesSaved: png.length, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  } catch (error) {
    if (error.name === 'BrowserError') throw error;
    if (error.code === 'EEXIST') fail('SCREENSHOT_EXISTS', 'Destination already exists. No existing file was overwritten.', { path: target.path });
    fail('SCREENSHOT_WRITE_FAILED', 'Could not save screenshot. A partial file may exist; do not blindly retry.', { path: target.path, reason: error.message });
  }
}

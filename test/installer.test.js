import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createPublicKey } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await fs.readFile(path.join(root, 'extension', 'manifest.json'), 'utf8'));
const expectedId = 'ibagmjmkcihgpenafipchfdallacoled';
function extensionId(key) {
  return [...createHash('sha256').update(Buffer.from(key, 'base64')).digest().subarray(0, 16)]
    .flatMap(byte => [String.fromCharCode(97 + (byte >> 4)), String.fromCharCode(97 + (byte & 15))]).join('');
}
test('unpacked extension has a valid stable public key and location-independent ID', () => {
  const der = Buffer.from(manifest.key, 'base64');
  assert.equal(createPublicKey({ key: der, type: 'spki', format: 'der' }).asymmetricKeyType, 'rsa');
  assert.equal(extensionId(manifest.key), expectedId);
  assert.equal(extensionId(JSON.parse(JSON.stringify(manifest)).key), expectedId);
});
test('PowerShell setup derives allowed origin without an ID argument or registry changes', { skip: process.platform !== 'win32' }, async t => {
  const scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch, { recursive: true });
  const temp = await fs.mkdtemp(path.join(scratch, 'installer-test-'));
  t.after(async () => {
    const resolved = path.resolve(temp);
    assert.ok(resolved.startsWith(path.resolve(scratch) + path.sep));
    await fs.rm(resolved, { recursive: true, force: true });
    await fs.rmdir(scratch).catch(() => {});
  });
  const output = path.join(temp, 'generated');
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'setup-host.ps1'), '-OutputDirectory', output], { windowsHide: true });
  const host = JSON.parse(await fs.readFile(path.join(output, 'native-host.json'), 'utf8'));
  assert.deepEqual(host.allowed_origins, [`chrome-extension://${expectedId}/`]);
  assert.equal(host.name, 'com.wayneadams.paired_browser');
  assert.equal(host.type, 'stdio');
  assert.equal(host.path, path.join(root, 'native', 'bin', 'Release', 'net9.0-windows', 'PairedBrowser.Native.exe'));
  assert.match(stdout, /derived automatically: ibagmjmkcihgpenafipchfdallacoled/);
  assert.match(stdout, /No registry change made/);
});
test('installation scripts parse correctly on Windows PowerShell 5.1', { skip: process.platform !== 'win32' }, async () => {
  for (const name of ['install.ps1', 'setup-host.ps1']) {
    const file = path.join(root, 'scripts', name).replace(/'/g, "''");
    const command = `$tokens=$null; $errors=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}',[ref]$tokens,[ref]$errors); if ($errors.Count) { throw ($errors | ConvertTo-Json) }`;
    await run('powershell.exe', ['-NoProfile', '-Command', command], { windowsHide: true });
  }
});

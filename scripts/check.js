import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const roots = ['src', 'scripts', 'extension', 'companion', 'test'];
let count = 0;
async function walk(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(file);
    else if (/\.(js|mjs|cjs)$/.test(file)) { execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' }); count++; }
  }
}
for (const dir of roots) { try { await walk(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
console.log(`Syntax checks passed for ${count} JavaScript files.`);

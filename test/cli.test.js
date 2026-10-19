import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/cli.js';
import { authorized } from '../src/config.js';
test('CLI parses quoted path options and flags without guessing unknown options', () => {
  assert.deepEqual(parse(['session', 'start', '--workspace', 'C:\\a path', '--editor-hwnd=4294967297']), { words: ['session', 'start'], options: { workspace: 'C:\\a path', 'editor-hwnd': '4294967297' } });
  assert.throws(() => parse(['--unknown']), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => parse(['--session']), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => parse(['--foreground=true']), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(parse(['render-document', '--session', 'owned-session', '--selector', 'figure:nth-of-type(2)', '--output', 'scratch/figure.png', '--full-page']), { words: ['render-document'], options: { session: 'owned-session', selector: 'figure:nth-of-type(2)', output: 'scratch/figure.png', 'full-page': true } });
});
test('token authentication rejects absent, wrong, and type-confused tokens', () => {
  assert.equal(authorized('abc', 'abc'), true);
  assert.equal(authorized('abcd', 'abc'), false);
  assert.equal(authorized('abd', 'abc'), false);
  assert.equal(authorized(null, 'abc'), false);
  assert.equal(authorized({ toString: () => 'abc' }, 'abc'), false);
});

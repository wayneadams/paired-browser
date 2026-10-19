import test from 'node:test';
import assert from 'node:assert/strict';
import { domOperation } from '../extension/dom.mjs';

class Input {
  constructor() { this.events = []; this.disabled = false; this.readOnly = false; this.type = 'text'; }
  get value() { return this._value; }
  set value(value) { this._value = value; }
  dispatchEvent(event) { this.events.push(event.type); }
  click() { this.clicked = true; }
}
globalThis.HTMLInputElement = Input;
globalThis.HTMLTextAreaElement = class {};
globalThis.HTMLSelectElement = class {};
let elements = [];
globalThis.document = { querySelectorAll: () => elements };

test('fill uses native prototype setter instead of framework instance setter', () => {
  const input = new Input();
  Object.defineProperty(input, 'value', { set() { throw new Error('Framework instance setter must not be used.'); } });
  elements = [input];
  assert.deepEqual(domOperation('fill', { selector: '#input', value: 'hello' }), { input: 'synthetic DOM fill', trusted: false });
  assert.equal(input._value, 'hello');
  assert.deepEqual(input.events, ['input', 'change']);
});

test('synthetic click requires exactly one enabled target', () => {
  const input = new Input();
  elements = [input];
  assert.equal(domOperation('click', { selector: '#input' }).trusted, false);
  assert.equal(input.clicked, true);
  input.disabled = true;
  assert.equal(domOperation('click', { selector: '#input' }).__error.code, 'ELEMENT_DISABLED');
  elements = [input, new Input()];
  assert.equal(domOperation('click', { selector: 'input' }).__error.code, 'DOM_ERROR');
});

test('file and readonly inputs are not synthetically filled', () => {
  const input = new Input();
  elements = [input];
  input.type = 'file';
  assert.equal(domOperation('fill', { selector: '#input', value: 'x' }).__error.code, 'INPUT_DENIED');
  input.type = 'text';
  input.readOnly = true;
  assert.equal(domOperation('fill', { selector: '#input', value: 'x' }).__error.code, 'INPUT_DENIED');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { FORM_OPERATIONS, dispatchForm, formDOM } from '../extension/forms.mjs';

class Element {
  constructor(tag = 'DIV', attrs = {}) { this.tagName = tag; this.attrs = attrs; this.textContent = ''; this.events = []; this.children = []; this.disabled = false; }
  getAttribute(name) { return this.attrs[name] ?? null; }
  matches(selector) { return selector === ':disabled' && !!this.disabled; }
  getClientRects() { return this.hidden ? [] : [{}]; }
  closest() { return this.getAttribute('role') === 'combobox' ? this : null; }
  querySelectorAll(selector) {
    if (selector === '[role="listbox"]') return this.children.filter(c => c.getAttribute('role') === 'listbox');
    if (selector.startsWith('[data-value]')) return this.children.filter(c => c.getAttribute('data-value') != null &&
      (c.getAttribute('aria-selected') === 'true' || c.getAttribute('data-selected') === 'true'));
    return this.children.filter(c => c.getAttribute('role') === 'option' &&
      (!selector.includes('aria-selected') || c.getAttribute('aria-selected') === 'true'));
  }
  focus() { this.focused = true; }
  click() { this.clicks = (this.clicks || 0) + 1; this.onClick?.(); }
  dispatchEvent(event) { this.events.push(event.type); this.onEvent?.(event); }
}
class Input extends Element {
  constructor(type = 'text', attrs) { super('INPUT', attrs); this.type = type; this._value = ''; this._checked = false; }
  get value() { return this._value; }
  set value(value) { this._value = value; }
  get checked() { return this._checked; }
  set checked(value) { this._checked = value; }
  click() { super.click(); if (this.type === 'checkbox') this.checked = !this.checked; if (this.type === 'radio') this.checked = true; }
}
class Option extends Element {
  constructor(value, label) { super('OPTION'); this.value = value; this.label = label; this._selected = false; }
  get selected() { return this._selected; }
  set selected(value) { this._selected = value; }
}
class Select extends Element {
  constructor(options, multiple = false) { super('SELECT'); this.options = options; this.multiple = multiple; options.forEach(o => { o.parentElement = this; }); }
  get value() { return this.options.find(o => o.selected)?.value ?? ''; }
  set value(value) { this.options.forEach(o => { o.selected = o.value === value; }); }
}
function setup(el, extra = {}) {
  globalThis.document = { querySelectorAll: selector => selector === '#target' ? [el] : [], getElementById: id => extra[id] ?? null };
  globalThis.getComputedStyle = () => ({ visibility: 'visible' });
  let checks = 0;
  const frames = [];
  const ctx = { checked: async () => { checks++; }, runDOM: async (func, args, frameId) => {
    frames.push(frameId);
    // Exercise serialization, not accidental access to the module's closure.
    return (0, eval)(`(${func.toString()})`)(...args);
  } };
  return { ctx, frames, checks: () => checks };
}
const args = more => ({ selector: '#target', wait_ms: 0, ...more });

test('exports only assigned operations', () => {
  assert.deepEqual([...FORM_OPERATIONS], ['set_date', 'set_combobox', 'select_option', 'check']);
});
test('native date is canonical ISO, supports leap years and routes frame execution', async () => {
  const input = new Input('date');
  const fixture = setup(input);
  const result = await dispatchForm('set_date', args({ date: '2000-02-29', frameId: 'opaque.frame' }), fixture.ctx);
  assert.equal(result.landed, true);
  assert.equal(result.actual.value, '2000-02-29');
  assert.equal(result.trusted, false);
  assert.ok(fixture.checks() >= 6);
  assert.ok(fixture.frames.every(id => id === 'opaque.frame'));
  assert.deepEqual(input.events, ['input', 'change']);
});
test('real calendar validation rejects invalid and noncanonical dates before input', async () => {
  for (const date of ['1900-02-29', '2026-02-29', '2024-02-30', '2026-04-31', '2026-13-01', '2026-00-01', '0000-01-01', '2026-01-00', '2026-1-01', 'x']) {
    const input = new Input('date');
    await assert.rejects(dispatchForm('set_date', args({ date }), setup(input).ctx), { code: 'INVALID_DATE' });
    assert.deepEqual(input.events, []);
  }
});
test('native date honors inclusive min/max and validity readback', async () => {
  const input = new Input('date'); input.min = '2024-02-29'; input.max = '2024-03-01';
  const { ctx } = setup(input);
  await assert.rejects(dispatchForm('set_date', args({ date: '2024-02-28' }), ctx), { code: 'DATE_OUT_OF_RANGE' });
  await assert.rejects(dispatchForm('set_date', args({ date: '2024-03-02' }), ctx), { code: 'DATE_OUT_OF_RANGE' });
  assert.equal((await dispatchForm('set_date', args({ date: input.min }), ctx)).landed, true);
  input.validity = { valid: false };
  assert.equal((await dispatchForm('set_date', args({ date: input.max }), ctx)).landed, false);
});
test('masked formats must be discoverable and unique', async () => {
  const input = new Input('text', { placeholder: 'DD/MM/YYYY' });
  const { ctx } = setup(input);
  assert.equal((await dispatchForm('set_date', args({ date: '2024-02-29' }), ctx)).actual.value, '29/02/2024');
  input.attrs['aria-label'] = 'MM/DD/YYYY';
  await assert.rejects(dispatchForm('set_date', args({ date: '2024-02-29' }), ctx), { code: 'UNSUPPORTED_DATE_FORMAT' });
  input.attrs = { placeholder: 'Choose date' };
  await assert.rejects(dispatchForm('set_date', args({ date: '2024-02-29' }), ctx), { code: 'UNSUPPORTED_DATE_FORMAT' });
});
test('readonly, disabled, inherited disabled and aria-disabled are denied', async () => {
  for (const flag of ['readOnly', 'disabled', 'inherited', 'aria']) {
    const input = new Input('date');
    if (flag === 'inherited') input.matches = () => true;
    else if (flag === 'aria') input.attrs['aria-disabled'] = 'true';
    else input[flag] = true;
    await assert.rejects(dispatchForm('set_date', args({ date: '2024-02-29' }), setup(input).ctx), {
      code: flag === 'readOnly' ? 'INPUT_READONLY' : 'ELEMENT_DISABLED' });
    assert.deepEqual(input.events, []);
  }
});
test('prototype setter bypasses React instance tracker and controlled refusal is measured', async () => {
  const input = new Input('date');
  Object.defineProperty(input, 'value', { get() { return this._value; }, set() { throw new Error('instance tracker'); } });
  const { ctx } = setup(input);
  assert.equal((await dispatchForm('set_date', args({ date: '2024-02-29' }), ctx)).ok, true);
  input.onEvent = () => { input._value = ''; };
  const result = await dispatchForm('set_date', args({ date: '2024-03-01' }), ctx);
  assert.equal(result.landed, false);
  assert.equal(result.actual.value, '');
});
test('native select prioritizes value then text and rejects ambiguous partial/duplicate matches', async () => {
  const select = new Select([new Option('a', 'Alpha'), new Option('Alpha', 'Alpine'), new Option('b', 'Beta')]);
  const { ctx } = setup(select);
  assert.deepEqual((await dispatchForm('select_option', args({ option: 'Alpha' }), ctx)).actual.values, ['Alpha']);
  assert.deepEqual((await dispatchForm('select_option', args({ option: 'beta' }), ctx)).actual.values, ['b']);
  await assert.rejects(dispatchForm('select_option', args({ option: 'Al' }), ctx), { code: 'AMBIGUOUS_OPTION' });
  select.options.push(new Option('c', 'Beta'));
  await assert.rejects(dispatchForm('select_option', args({ option: 'Beta' }), ctx), { code: 'AMBIGUOUS_OPTION' });
});
test('native select disabled option/group and controlled refusal', async () => {
  const option = new Option('a', 'Alpha'); const select = new Select([option]);
  const { ctx } = setup(select);
  option.disabled = true;
  await assert.rejects(dispatchForm('select_option', args({ option: 'a' }), ctx), { code: 'OPTION_DISABLED' });
  option.disabled = false; option.parentElement = new Element('OPTGROUP'); option.parentElement.disabled = true;
  await assert.rejects(dispatchForm('select_option', args({ option: 'a' }), ctx), { code: 'OPTION_DISABLED' });
  option.parentElement.disabled = false;
  Object.defineProperty(select, 'value', { get() { return this.options.find(o => o.selected)?.value ?? ''; }, set() { throw new Error('tracker'); } });
  select.onEvent = () => { option.selected = false; };
  const result = await dispatchForm('select_option', args({ option: 'a' }), ctx);
  assert.equal(result.landed, false); assert.deepEqual(result.actual.values, []);
});
test('duplicate native values cannot falsely verify the wrong labeled option', async () => {
  const select = new Select([new Option('same', 'First'), new Option('same', 'Second')]);
  await assert.rejects(dispatchForm('select_option', args({ option: 'Second' }), setup(select).ctx), { code: 'AMBIGUOUS_OPTION' });
  assert.deepEqual(select.events, []);
});
test('native multiple selection replaces selection and rejects duplicates before mutation', async () => {
  const select = new Select([new Option('a', 'Alpha'), new Option('b', 'Beta'), new Option('c', 'Gamma')], true);
  select.options[2].selected = true;
  const { ctx } = setup(select);
  assert.deepEqual((await dispatchForm('select_option', args({ values: ['Alpha', 'b'] }), ctx)).actual.values, ['a', 'b']);
  await assert.rejects(dispatchForm('select_option', args({ values: ['a', 'Alpha'] }), ctx), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(select.options.filter(o => o.selected).map(o => o.value), ['a', 'b']);
  select.multiple = false;
  await assert.rejects(dispatchForm('select_option', args({ values: ['a', 'b'] }), ctx), { code: 'INVALID_ARGUMENT' });
});
test('checkbox and radio are idempotent, read back refusal and allow explicit false radio', async () => {
  for (const type of ['checkbox', 'radio']) {
    const input = new Input(type); const { ctx } = setup(input);
    assert.equal((await dispatchForm('check', args({ checked: true }), ctx)).actual.checked, true);
    assert.equal((await dispatchForm('check', args({ checked: true }), ctx)).changed, false);
    assert.equal(input.clicks, 1);
    assert.equal((await dispatchForm('check', args({ checked: false }), ctx)).actual.checked, false);
    input.click = () => {};
    assert.equal((await dispatchForm('check', args({ checked: true }), ctx)).landed, false);
    await assert.rejects(dispatchForm('check', args({ checked: 'true' }), ctx), { code: 'INVALID_ARGUMENT' });
  }
});
function custom(labels) {
  const input = new Input('text', { role: 'combobox', 'aria-controls': 'list' });
  const root = new Element('DIV', { role: 'listbox' });
  root.children = labels.map(label => { const option = new Element('DIV', { role: 'option' }); option.textContent = label;
    option.onClick = () => { option.attrs['aria-selected'] = 'true'; input._value = ''; }; return option; });
  return { input, root, ...setup(input, { list: root }) };
}
test('custom combobox uses React setter and exact case-insensitive ARIA option', async () => {
  const fixture = custom(['Denmark', 'Denmark East']);
  Object.defineProperty(fixture.input, 'value', { get() { return this._value; }, set() { throw new Error('tracker'); } });
  const result = await dispatchForm('set_combobox', args({ value: 'denmark' }), fixture.ctx);
  assert.equal(result.landed, true); assert.equal(fixture.input.focused, true);
  assert.equal(fixture.root.children[0].clicks, 1); assert.equal(fixture.root.children[1].clicks, undefined);
});
test('custom partial ambiguity, disabled and unrelated global options never choose arbitrary match', async () => {
  const fixture = custom(['Denmark East', 'Denmark West']);
  await assert.rejects(dispatchForm('set_combobox', args({ value: 'Denmark' }), fixture.ctx), { code: 'AMBIGUOUS_OPTION' });
  assert.ok(fixture.root.children.every(o => !o.clicks));
  fixture.root.children[0].textContent = 'Denmark'; fixture.root.children[0].attrs['aria-disabled'] = 'true';
  await assert.rejects(dispatchForm('set_combobox', args({ value: 'Denmark' }), fixture.ctx), { code: 'OPTION_DISABLED' });
  delete fixture.input.attrs['aria-controls'];
  const result = await dispatchForm('set_combobox', args({ value: 'Denmark' }), fixture.ctx);
  assert.equal(result.reason, 'OPTION_NOT_FOUND');
});
test('unchanged query or unrelated DOM changes cannot prove custom selection', async () => {
  const fixture = custom(['US']); fixture.root.children[0].onClick = () => { fixture.input.status = 'changed'; };
  const result = await dispatchForm('set_combobox', args({ value: 'US' }), fixture.ctx);
  assert.equal(result.landed, false); assert.equal(result.reason, 'SELECTION_UNVERIFIED');
  assert.equal(result.actual.value, 'US');
});
test('custom dropdown verifies changed trigger text and ignores hidden options', async () => {
  const trigger = new Element('BUTTON', { 'aria-controls': 'list', 'aria-owns': 'list' }); trigger.textContent = 'Choose';
  const root = new Element('DIV', { role: 'listbox' });
  const hidden = new Element('DIV', { role: 'option' }); hidden.textContent = 'Denmark'; hidden.hidden = true;
  const option = new Element('DIV', { role: 'option' }); option.textContent = 'Denmark';
  option.onClick = () => { trigger.textContent = 'Denmark'; root.children = []; };
  root.children = [hidden, option];
  const result = await dispatchForm('select_option', args({ option: 'Denmark' }), setup(trigger, { list: root }).ctx);
  assert.equal(result.landed, true); assert.equal(result.actual.text, 'Denmark'); assert.equal(hidden.clicks, undefined);
});
test('already selected custom options are not toggled off', async () => {
  const fixture = custom(['Denmark']); fixture.root.children[0].attrs['aria-selected'] = 'true';
  fixture.root.children[0].onClick = () => { fixture.root.children[0].attrs['aria-selected'] = 'false'; };
  assert.equal((await dispatchForm('set_combobox', args({ value: 'Denmark' }), fixture.ctx)).landed, true);
  assert.equal(fixture.root.children[0].clicks, undefined);
});
test('multiple ARIA selections require all choices retained and selected chips support closed lists', async () => {
  const fixture = custom(['Denmark', 'Sweden']);
  assert.equal((await dispatchForm('set_combobox', args({ values: ['Denmark', 'Sweden'] }), fixture.ctx)).landed, true);
  for (const option of fixture.root.children) {
    option.attrs['aria-selected'] = 'false';
    option.onClick = () => { fixture.root.children.forEach(o => { o.attrs['aria-selected'] = 'false'; }); option.attrs['aria-selected'] = 'true'; };
  }
  const result = await dispatchForm('set_combobox', args({ values: ['Denmark', 'Sweden'] }), fixture.ctx);
  assert.equal(result.landed, false); assert.equal(result.reason, 'MULTI_SELECTION_NOT_RETAINED');
  const chips = custom(['Norway']); const option = chips.root.children[0]; option.attrs['data-value'] = 'no';
  option.onClick = () => { const chip = new Element('SPAN', { 'data-value': 'no', 'data-selected': 'true' }); chips.input.children.push(chip); chips.root.children = []; chips.input._value = ''; };
  assert.equal((await dispatchForm('set_combobox', args({ value: 'Norway' }), chips.ctx)).landed, true);
});
test('bounded custom wait checks route repeatedly while waiting for rendered options', async () => {
  const fixture = custom([]); let calls = 0;
  const original = fixture.ctx.runDOM;
  fixture.ctx.runDOM = async (...params) => {
    if (params[1][0] === 'choose' && ++calls === 2) {
      const option = new Element('DIV', { role: 'option' }); option.textContent = 'Denmark';
      option.onClick = () => { option.attrs['aria-selected'] = 'true'; }; fixture.root.children.push(option);
    }
    return original(...params);
  };
  const result = await dispatchForm('set_combobox', { selector: '#target', value: 'Denmark', wait_ms: 400 }, fixture.ctx);
  assert.equal(result.landed, true); assert.equal(calls, 2); assert.ok(fixture.checks() > 10);
});
test('asynchronous controlled rollback is caught during stable readback', async () => {
  const input = new Input('date'); const { ctx } = setup(input);
  input.onEvent = event => { if (event.type === 'change') setTimeout(() => { input._value = ''; }, 20); };
  const result = await dispatchForm('set_date', { selector: '#target', date: '2024-02-29', wait_ms: 160 }, ctx);
  assert.equal(result.landed, false); assert.equal(result.actual.value, '');
});
test('route failure during wait aborts without repeating mutation', async () => {
  const fixture = custom([]); let checks = 0;
  fixture.ctx.checked = async () => { if (++checks === 9) throw Object.assign(new Error('moved'), { code: 'ROUTE_STALE' }); };
  await assert.rejects(dispatchForm('set_combobox', { selector: '#target', value: 'Denmark', wait_ms: 300 }, fixture.ctx), { code: 'ROUTE_STALE' });
  assert.equal(fixture.input.clicks, 1);
});
test('invalid wait/choice arguments and nonunique target fail closed', async () => {
  const fixture = custom(['Denmark']);
  for (const wait_ms of [-1, 20001, NaN]) await assert.rejects(dispatchForm('set_combobox', args({ value: 'Denmark', wait_ms }), fixture.ctx), { code: 'INVALID_ARGUMENT' });
  for (const values of [[], ['Denmark', 'denmark'], [null]]) await assert.rejects(dispatchForm('set_combobox', args({ values }), fixture.ctx), { code: 'INVALID_ARGUMENT' });
  globalThis.document.querySelectorAll = () => [fixture.input, fixture.input];
  assert.equal(formDOM('prepare', 'check', args({ checked: true })).__error.code, 'ELEMENT_NOT_UNIQUE');
});

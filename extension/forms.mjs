import { withTimeout } from './core.mjs';
export const FORM_OPERATIONS = new Set(['set_date', 'set_combobox', 'select_option', 'check']);

// Independently implemented after reviewing Agent360 Browser MCP 1.30.1 (MIT),
// extension/background.js set_date/set_combobox/select_option. No source copied.
// Native prototype setters bypass framework instance trackers; page changes alone
// are deliberately not treated as proof of selection. See THIRD_PARTY_NOTICES.
// Every DOM helper lives inside this function: runDOM serializes it into a frame.
export function formDOM(phase, operation, args, state = {}) {
  const fail = (code, message) => ({ __error: { code, message } });
  const norm = value => String(value ?? '').trim().toLowerCase();
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const disabled = el => !!el.disabled || el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true';
  const emit = el => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const setter = (el, key, value) => {
    let proto = Object.getPrototypeOf(el);
    while (proto) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      if (descriptor?.set) { descriptor.set.call(el, value); return; }
      proto = Object.getPrototypeOf(proto);
    }
    throw new Error(`No native ${key} setter is available.`);
  };
  const match = (options, wanted, native) => {
    const tiers = native
      ? [o => o.value === wanted, o => o.label === wanted, o => norm(o.label) === norm(wanted),
        o => norm(o.label).includes(norm(wanted))]
      : [o => norm(o.label) === norm(wanted), o => norm(o.label).includes(norm(wanted))];
    for (const predicate of tiers) {
      const found = options.filter(predicate);
      if (found.length > 1) return fail('AMBIGUOUS_OPTION', `More than one option matches ${JSON.stringify(wanted)}.`);
      if (found.length === 1) {
        if (disabled(found[0].el) || disabled(found[0].el.parentElement || found[0].el)) {
          return fail('OPTION_DISABLED', 'The matching option is disabled.');
        }
        return found[0];
      }
    }
    return null;
  };
  try {
    if (Number.isFinite(state.deadline) && Date.now() >= state.deadline && ['prepare', 'choose'].includes(phase)) return fail('FORM_TIMEOUT', 'Form deadline expired before this DOM mutation.');
    const selector = args.selector || args.target;
    if (typeof selector !== 'string' || !selector.trim()) return fail('INVALID_ARGUMENT', 'A CSS selector is required.');
    const elements = document.querySelectorAll(selector);
    if (elements.length !== 1) return fail('ELEMENT_NOT_UNIQUE', `Selector matched ${elements.length} elements.`);
    const el = elements[0];
    const nativeSelect = el.tagName === 'SELECT';
    const input = el.tagName === 'INPUT';
    const selectedNative = () => [...el.options].filter(o => o.selected).map(o => o.value);
    const scope = () => {
      const ids = `${el.getAttribute('aria-controls') || ''} ${el.getAttribute('aria-owns') || ''}`.trim().split(/\s+/).filter(Boolean);
      if (ids.length) return [...new Set(ids.map(id => document.getElementById(id)).filter(Boolean))];
      if (el.getAttribute('role') === 'listbox') return [el];
      return [...el.querySelectorAll('[role="listbox"]')];
    };
    const options = () => scope().flatMap(root => [...root.querySelectorAll('[role="option"]')])
      .filter(visible).map(option => ({ el: option, label: (option.getAttribute('aria-label') || option.textContent || '').trim(),
        value: option.getAttribute('data-value') ?? option.getAttribute('value') }));
    const customRead = () => {
      const selected = scope().flatMap(root => [...root.querySelectorAll('[role="option"][aria-selected="true"]')])
        .map(o => (o.getAttribute('aria-label') || o.textContent || '').trim());
      // Explicit selected chip markup is evidence; arbitrary surrounding text is not.
      const chipRoot = el.closest('[role="combobox"]') || el.parentElement || el;
      const chips = [...chipRoot.querySelectorAll('[data-value][aria-selected="true"], [data-value][data-selected="true"]')]
        .map(o => o.getAttribute('data-value'));
      return { value: 'value' in el ? el.value : null, text: (el.textContent || '').trim(), selected, chips };
    };
    if (phase === 'read') {
      if (operation === 'check') return { checked: !!el.checked };
      if (operation === 'set_date') return { value: el.value, valid: el.validity ? el.validity.valid : true };
      if (nativeSelect) return { values: selectedNative(), value: el.value };
      return customRead();
    }
    if (disabled(el)) return fail('ELEMENT_DISABLED', 'The target is disabled.');
    if (el.readOnly || el.getAttribute('aria-readonly') === 'true') return fail('INPUT_READONLY', 'The target is readonly.');
    if (operation === 'check') {
      if (!input || !['checkbox', 'radio'].includes(el.type)) return fail('INPUT_DENIED', 'check requires a native checkbox or radio.');
      if (typeof args.checked !== 'boolean') return fail('INVALID_ARGUMENT', 'checked must be a boolean.');
      const before = !!el.checked;
      if (before !== args.checked) {
        if (args.checked || el.type === 'checkbox') el.click();
        else { setter(el, 'checked', false); emit(el); }
      }
      return { kind: 'check', expected: args.checked, before, changed: before !== args.checked };
    }
    if (operation === 'set_date') {
      const iso = args.date;
      if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return fail('INVALID_DATE', 'date must be YYYY-MM-DD.');
      const [year, month, day] = iso.split('-').map(Number);
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) return fail('INVALID_DATE', 'date is not a real calendar date.');
      if (!input || !['date', 'text', 'tel'].includes(el.type)) return fail('UNSUPPORTED_CONTROL', 'Only native date or discoverable masked text inputs are supported; calendar picker navigation is not implemented.');
      if ((/^\d{4}-\d{2}-\d{2}$/.test(el.min || '') && iso < el.min) ||
          (/^\d{4}-\d{2}-\d{2}$/.test(el.max || '') && iso > el.max)) return fail('DATE_OUT_OF_RANGE', 'date is outside min/max.');
      let expected = iso;
      let format = 'YYYY-MM-DD';
      if (el.type !== 'date') {
        const hints = [el.getAttribute('data-date-format'), el.getAttribute('placeholder'), el.getAttribute('aria-label')];
        const formats = hints.map(hint => String(hint || '').toUpperCase().match(/(?:YYYY|MM|DD)[/.-](?:YYYY|MM|DD)[/.-](?:YYYY|MM|DD)/)?.[0])
          .filter(Boolean).filter(f => ['YYYY', 'MM', 'DD'].every(token => f.split(/[/.-]/).filter(t => t === token).length === 1));
        if (!formats.length || new Set(formats).size !== 1) return fail('UNSUPPORTED_DATE_FORMAT', 'No unique YYYY/MM/DD token format is discoverable; calendar picker navigation is not implemented.');
        format = formats[0];
        const parts = { YYYY: iso.slice(0, 4), MM: iso.slice(5, 7), DD: iso.slice(8, 10) };
        expected = format.replace(/YYYY|MM|DD/g, token => parts[token]);
      }
      const before = el.value;
      setter(el, 'value', expected);
      emit(el);
      return { kind: 'date', expected, before, format };
    }
    if (nativeSelect) {
      const requested = args.values ?? [args.option ?? args.value ?? args.label];
      if (!Array.isArray(requested) || !requested.length || requested.length > 100 || requested.some(v => typeof v !== 'string' || !v.trim()) ||
          (!el.multiple && requested.length !== 1)) return fail('INVALID_ARGUMENT', 'Provide nonempty string choices; multiple choices require a multiple select.');
      const all = [...el.options].map(option => ({ el: option, value: option.value, label: (option.label || option.textContent || '').trim() }));
      const choices = [];
      for (const wanted of requested) {
        const choice = match(all, wanted, true);
        if (choice?.__error) return choice;
        if (!choice) return fail('OPTION_NOT_FOUND', `No option matches ${JSON.stringify(wanted)}.`);
        if (all.filter(o => o.value === choice.value).length > 1) return fail('AMBIGUOUS_OPTION', 'The matching native option has a duplicate value.');
        if (choices.includes(choice.el)) return fail('INVALID_ARGUMENT', 'Requested choices resolve to the same option.');
        choices.push(choice.el);
      }
      const before = selectedNative();
      if (el.multiple) for (const option of el.options) setter(option, 'selected', choices.includes(option));
      else setter(el, 'value', choices[0].value);
      emit(el);
      return { kind: 'select', expected: choices.map(o => o.value), before };
    }
    if (!visible(el)) return fail('ELEMENT_NOT_VISIBLE', 'Custom control is not rendered.');
    if (phase === 'prepare') {
      const before = customRead();
      if (operation === 'set_combobox') {
        if (!input || !['text', 'search', 'tel'].includes(el.type)) return fail('UNSUPPORTED_CONTROL', 'Autocomplete requires a native editable input.');
        const count = args.query_chars ?? 4;
        if (!Number.isInteger(count) || count < 1) return fail('INVALID_ARGUMENT', 'query_chars must be a positive integer.');
      }
      el.focus();
      el.click();
      if (operation === 'set_combobox') {
        const count = args.query_chars ?? 4;
        setter(el, 'value', state.wanted.slice(0, count));
        emit(el);
      }
      return { kind: 'custom', before };
    }
    if (phase === 'choose') {
      const all = options();
      const choice = match(all, state.wanted, false);
      if (choice?.__error) return choice;
      if (!choice) return { pending: true, available: all.map(o => o.label).slice(0, 50) };
      const beforeClick = customRead();
      if (choice.el.getAttribute('aria-selected') !== 'true') choice.el.click();
      return { kind: 'custom', expected: choice.label, optionValue: choice.value, beforeClick };
    }
    return fail('UNKNOWN_OPERATION', 'Unsupported form phase.');
  } catch (error) { return fail('DOM_ERROR', error.message); }
}

export async function dispatchForm(operation, args, ctx) {
  const error = (code, message) => Object.assign(new Error(message), { code });
  if (!FORM_OPERATIONS.has(operation)) throw error('UNKNOWN_OPERATION', 'Unsupported form operation.');
  const timeout = args.wait_ms ?? args.timeout ?? 3000;
  if (!Number.isFinite(timeout) || timeout < 0 || timeout > 20000) throw error('INVALID_ARGUMENT', 'Form wait must be between 0 and 20000 ms.');
  // wait_ms:0 means one immediate attempt, not an unbounded CDP operation.
  const deadline = Math.min(Date.now() + (timeout === 0 ? 5000 : timeout), Number.isFinite(ctx.deadline) ? ctx.deadline : Infinity);
  let mutationIssued = false;
  const remaining = () => {
    const value = deadline - Date.now();
    if (value <= 0) throw error('FORM_TIMEOUT', mutationIssued ? 'Form budget expired; an already-issued mutation may have occurred. No later mutation will run.' : 'Form budget expired before mutation.');
    return value;
  };
  const run = async (phase, state) => {
    await withTimeout(ctx.checked(), remaining(), 'FORM_TIMEOUT');
    remaining();
    if (phase === 'prepare' || phase === 'choose') mutationIssued = true;
    const result = await withTimeout(ctx.runDOM(formDOM, [phase, operation, args, { ...state, deadline }], args.frameId), remaining(), 'FORM_TIMEOUT');
    await withTimeout(ctx.checked(), remaining(), 'FORM_TIMEOUT');
    if (result?.__error) throw error(result.__error.code, result.__error.message);
    return result;
  };
  const pause = async () => {
    await ctx.checked();
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
  };
  const disclosure = { input: 'synthetic DOM', trusted: false };
  let first;
  // Probe without mutation to choose the native/custom path.
  const probe = await run('read');
  const custom = ['set_combobox', 'select_option'].includes(operation) && !Array.isArray(probe.values);
  if (!custom) {
    first = await run('prepare');
    let actual;
    let stableSince;
    do {
      if (actual === undefined || Date.now() < deadline) actual = await run('read');
      const landed = first.kind === 'check' ? actual.checked === first.expected
        : first.kind === 'date' ? actual.value === first.expected && actual.valid !== false
          : actual.values.length === first.expected.length && first.expected.every(v => actual.values.includes(v));
      if (landed) stableSince ??= Date.now(); else stableSince = undefined;
      if (timeout === 0 || (stableSince !== undefined && Date.now() - stableSince >= 100) || Date.now() >= deadline) {
        return { ...disclosure, ok: landed, landed, method: first.kind, requested: first.expected, actual,
          ...(first.format ? { format: first.format } : {}),
          ...(first.kind === 'check' ? { changed: actual.checked !== first.before } : {}),
          ...(!landed ? { reason: 'CONTROL_REFUSED_OR_INVALID' } : {}) };
      }
      await pause();
    } while (true);
  }
  const requested = args.values ?? [args.value ?? args.option ?? args.label];
  if (!Array.isArray(requested) || !requested.length || requested.length > 100 || requested.some(v => typeof v !== 'string' || !v.trim()) ||
      new Set(requested.map(v => v.trim().toLowerCase())).size !== requested.length || (args.multi === false && requested.length > 1)) {
    throw error('INVALID_ARGUMENT', 'Provide unique, nonempty string choices.');
  }
  const selections = [];
  for (const wanted of requested) {
    if (timeout > 0 && selections.length && Date.now() >= deadline) break;
    await run('prepare', { wanted });
    let choice;
    do {
      if (choice && timeout > 0 && Date.now() >= deadline) break;
      choice = await run('choose', { wanted });
      if (timeout === 0 || !choice.pending || Date.now() >= deadline) break;
      await pause();
    } while (true);
    if (choice.pending) return { ...disclosure, ok: false, landed: false, requested, selections, reason: 'OPTION_NOT_FOUND', available: choice.available };
    let actual;
    let landed = false;
    let stableSince;
    do {
      if (actual === undefined || Date.now() < deadline) actual = await run('read');
      const norm = v => String(v ?? '').trim().toLowerCase();
      const evidence = actual.selected.map(norm).includes(norm(choice.expected)) ||
        actual.chips.map(norm).some(v => v === norm(choice.expected) || (choice.optionValue != null && v === norm(choice.optionValue)));
      const changedValue = actual.value !== choice.beforeClick.value && norm(actual.value) === norm(choice.expected);
      const changedText = actual.text !== choice.beforeClick.text && norm(actual.text) === norm(choice.expected);
      landed = evidence || (requested.length === 1 && (changedValue || changedText));
      if (landed) stableSince ??= Date.now(); else stableSince = undefined;
      if (timeout === 0 || (stableSince !== undefined && Date.now() - stableSince >= 100) || Date.now() >= deadline) break;
      await pause();
    } while (true);
    selections.push({ wanted, selected: choice.expected, optionValue: choice.optionValue, beforeClick: choice.beforeClick, landed, actual });
    if (!landed) return { ...disclosure, ok: false, landed: false, requested, selections, actual, reason: 'SELECTION_UNVERIFIED',
      limitation: 'Selection must be readable as aria-selected options, explicit data-value selected chips, or a changed single control value/text.' };
  }
  const actual = timeout > 0 && Date.now() >= deadline && selections.length ? selections.at(-1).actual : await run('read');
  const norm = v => String(v ?? '').trim().toLowerCase();
  const allRetained = selections.every(s => actual.selected.map(norm).includes(norm(s.selected)) ||
    actual.chips.map(norm).some(v => v === norm(s.selected) || (s.optionValue != null && v === norm(s.optionValue))) ||
    (requested.length === 1 && ((actual.value !== s.beforeClick.value && norm(actual.value) === norm(s.selected)) ||
      (actual.text !== s.beforeClick.text && norm(actual.text) === norm(s.selected)))));
  const landed = selections.length === requested.length && allRetained;
  return { ...disclosure, ok: landed, landed, requested, selections, actual,
    ...(!landed ? { reason: 'MULTI_SELECTION_NOT_RETAINED' } : {}) };
}

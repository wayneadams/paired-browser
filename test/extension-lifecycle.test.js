import test from 'node:test';
import assert from 'node:assert/strict';

function event() {
  const listeners = [];
  return { listeners, addListener: fn => listeners.push(fn), fire(...args) { for (const fn of listeners) fn(...args); } };
}
const log = [], connections = [], tabs = new Map();
const saved = {};
let nextTab = 20;
const store = { get: async key => ({ [key]: saved[key] }), set: async value => Object.assign(saved, value) };
globalThis.chrome = {
  storage: { local: store, session: store },
  runtime: {
    getURL: path => `chrome-extension://test/${path}`, onMessage: event(),
    sendMessage: async message => { log.push(message); },
    connectNative: () => {
      const connection = { onMessage: event(), onDisconnect: event(), disconnect() { this.onDisconnect.fire(); },
        postMessage(message) {
          log.push(message);
          if (['hello', 'inventory'].includes(message.kind)) queueMicrotask(() => {
            log.push({ kind: `${message.kind}.ack`, id: message.id });
            connection.onMessage.fire({ version: 1, kind: `${message.kind}.ack`, id: message.id });
          });
        }
      };
      connections.push(connection);
      return connection;
    }
  },
  alarms: { create() {}, clear() {}, onAlarm: event() },
  windows: {
    getAll: async () => [{ id: 2, type: 'normal', tabs: [...tabs.values()] }],
    get: async id => ({ id, type: 'normal', tabs: [...tabs.values()] }),
    onCreated: event(), onRemoved: event()
  },
  tabs: {
    get: async id => { if (!tabs.has(id)) throw new Error('No tab'); return tabs.get(id); },
    create: async options => {
      const tab = { id: nextTab++, ...options };
      tabs.set(tab.id, tab);
      log.push({ kind: 'created', ...options, tabId: tab.id });
      return tab;
    },
    update: async (id, options) => {
      const tab = tabs.get(id); if (!tab) throw new Error('No tab');
      Object.assign(tab, options);
      log.push({ kind: 'updated', tabId: id, ...options });
      return tab;
    },
    remove: async id => { log.push({ kind: 'removed', tabId: id }); tabs.delete(id); },
    onCreated: event(), onUpdated: event(), onActivated: event(), onAttached: event(), onDetached: event(), onRemoved: event()
  },
  debugger: { onEvent: event(), onDetach: event() }
};
await import('../extension/worker.js');
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
await settle();
function request(message, sender) {
  return new Promise(resolve => chrome.runtime.onMessage.listeners[0](message, sender, resolve));
}
async function command(id, windowId, operation, args = {}) {
  const connection = connections.at(-1);
  connection.onMessage.fire({ version: 1, kind: 'command', id, windowId, operation, args, deadline: Date.now() + 5000 });
  for (let i = 0; i < 200; i++) {
    const result = log.find(entry => entry.kind === 'result' && entry.id === id);
    if (result) return result;
    await settle();
  }
  throw new Error(`No result for ${operation}`);
}

test('hello and acknowledged inventory precede inactive explicit-window registration', () => {
  const created = log.findIndex(message => message.kind === 'created');
  assert.ok(created > log.findIndex(message => message.kind === 'hello.ack'));
  assert.ok(created > log.findIndex(message => message.kind === 'inventory.ack'));
  assert.equal(log[created].windowId, 2);
  assert.equal(log[created].active, false);
  const retry = log.findIndex(message => message.kind === 'registration.retry');
  const containing = log.findIndex(message => message.kind === 'inventory' && message.windows[0].tabs.length === 1);
  const ack = log.findIndex((message, index) => index > containing && message.kind === 'inventory.ack');
  assert.ok(retry > ack);
});

test('internal inventory refresh does not activate, adopt, or close tabs', async () => {
  const before = [...tabs.keys()];
  const result = await command('cmd-inventory', 2, 'internal_inventory', {});
  assert.equal(result.error, undefined);
  assert.deepEqual(result.result, { ok: true });
  assert.deepEqual([...tabs.keys()], before);
  assert.equal(log.some(message => message.kind === 'updated'), false);
});

test('internal pairing activation only targets the retained probe', async () => {
  const probe = [...tabs.values()].find(tab => tab.url.includes('registration.html'));
  assert.ok(probe);
  const denied = await command('cmd-pairing-denied', 2, 'internal_pairing_activate', { tabId: probe.id + 1000 });
  assert.equal(denied.error.code, 'REGISTRATION_NOT_FOUND');
  const result = await command('cmd-pairing', 2, 'internal_pairing_activate', { tabId: probe.id });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.result, { activated: true, windowId: 2, tabId: probe.id });
  assert.equal(tabs.get(probe.id).active, true);
  assert.ok(log.some(message => message.kind === 'registration.retry' && message.tabId === probe.id));
});

test('ordinary extension-page context validates nonce and current metadata without sender.tab', async () => {
  const tab = [...tabs.values()][0];
  const nonce = new URL(tab.url).searchParams.get('nonce');
  const message = { kind: 'registration.context', nonce, tabId: tab.id, windowId: 2 };
  const denied = await request({ ...message, nonce: 'wrong' }, { url: tab.url });
  assert.equal(denied.ok, false);
  const context = await request(message, { url: tab.url });
  assert.equal(context.ok, true);
  assert.equal(context.tabId, tab.id);
  assert.equal(context.identity.profileId, saved.profileId);
  assert.equal(log.filter(entry => entry.kind === 'removed').length, 0);
  assert.equal((await request({ kind: 'registration.complete', nonce, tabId: tab.id, windowId: 2, identity: { ...context.identity, epoch: 'old' } }, { url: tab.url })).ok, false);
  const complete = await request({ kind: 'registration.complete', nonce, tabId: tab.id, windowId: 2, identity: context.identity }, { url: tab.url });
  assert.equal(complete.ok, true);
  assert.equal(log.filter(entry => entry.kind === 'removed').length, 1);
});

test('already mapped windows do not get extra probes on window registration events', async () => {
  const creations = log.filter(message => message.kind === 'created').length;
  chrome.windows.onCreated.fire({ id: 2, type: 'normal' });
  await settle();
  assert.equal(log.filter(message => message.kind === 'created').length, creations);
});

test('reconnect keeps profile and worker epoch but creates a new connection identity', async () => {
  const first = log.find(message => message.kind === 'hello');
  connections[0].disconnect();
  chrome.alarms.onAlarm.fire({ name: 'bridge-reconnect' });
  await settle();
  const last = log.filter(message => message.kind === 'hello').at(-1);
  assert.equal(last.profileId, first.profileId);
  assert.equal(last.epoch, first.epoch);
  assert.notEqual(last.bridgeId, first.bridgeId);
  assert.equal(tabs.size, 1);
});

test('a new worker lifetime gets a fresh epoch and reuses the single retained probe', async () => {
  const previous = log.filter(message => message.kind === 'hello').at(-1);
  const creations = log.filter(message => message.kind === 'created').length;
  await import('../extension/worker.js?new-lifetime');
  await settle();
  const current = log.filter(message => message.kind === 'hello').at(-1);
  assert.equal(current.profileId, previous.profileId);
  assert.notEqual(current.epoch, previous.epoch);
  assert.notEqual(current.bridgeId, previous.bridgeId);
  assert.equal(log.filter(message => message.kind === 'created').length, creations);
  assert.equal(tabs.size, 1);
});

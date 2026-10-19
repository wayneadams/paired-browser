import { HOST, withTimeout } from './core.mjs';

const nonce = new URL(location.href).searchParams.get('nonce');
const status = document.querySelector('#status');
let pending = false;
async function register() {
  if (pending) return;
  pending = true;
  try {
    const before = await chrome.tabs.getCurrent();
    const context = await chrome.runtime.sendMessage({ kind: 'registration.context', nonce, tabId: before.id, windowId: before.windowId });
    if (!context?.ok) throw new Error(context?.error || 'Waiting for the broker connection. Select Retry when it is available.');
    if (before.id !== context.tabId || before.windowId !== context.windowId || context.nonce !== nonce) throw new Error('Registration route changed.');
    // Only this ordinary extension page launches the one-shot native host.
    const response = await withTimeout(chrome.runtime.sendNativeMessage(HOST, {
      ...context.identity, kind: 'map', windowId: before.windowId, tabId: before.id, nonce
    }), 15000, 'MAPPING_TIMEOUT');
    const after = await chrome.tabs.getCurrent();
    if (after.id !== before.id || after.windowId !== before.windowId) throw new Error('Registration route changed during mapping.');
    if (response?.kind !== 'map.ack' || response.ok !== true || response.windowId !== before.windowId) {
      throw new Error(response?.error?.message || 'Native window identity is unavailable. Activate this pairing tab and select Retry.');
    }
    const complete = await chrome.runtime.sendMessage({ kind: 'registration.complete', nonce, tabId: after.id, windowId: after.windowId, identity: context.identity });
    if (!complete?.ok) throw new Error('Bridge identity changed. Select Retry to pair the current bridge.');
    status.textContent = 'Paired. This owned probe page is closing.';
  } catch (error) { status.textContent = error.message; }
  finally { pending = false; }
}
document.querySelector('#retry').addEventListener('click', register);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') register(); });
chrome.runtime.onMessage.addListener(message => {
  if (message.kind === 'registration.retry') chrome.tabs.getCurrent().then(tab => { if (tab.id === message.tabId) register(); });
});
register();

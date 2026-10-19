import { fail } from './errors.js';
export function supportsCaptureOptions(version) {
  const match=/^(\d+)\.(\d+)\.(\d+)/.exec(version||'');const v=match?.slice(1).map(Number);
  return !!v&&(v[0]>0||v[1]>2||(v[1]===2&&v[2]>=1));
}
export async function requireCaptureOptions(owner,rpc) {
  const status=await rpc('doctor');const session=status.sessions.find(s=>s.sessionId===owner);const bridge=status.bridges.find(b=>b.bridgeId===session?.bridgeId);
  if(!session)fail('SESSION_MISSING','Capture session is no longer active.');
  if(!bridge)fail('ROUTE_STALE','Capture session belongs to a disconnected extension. Start a new session; no old tab was adopted.');
  if(!supportsCaptureOptions(bridge?.extensionVersion))fail('EXTENSION_RELOAD_REQUIRED','Capture timeout/focus-emulation controls require Paired Browser extension 0.2.1. Reload the unpacked extension; old code would ignore these options.');
}

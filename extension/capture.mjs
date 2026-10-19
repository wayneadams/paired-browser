import { fault, withTimeout } from './core.mjs';
const DEFAULT_TIMEOUT = 20000;
function captureError(code, message, details) { const error=fault(code,message);error.details=details;return error; }
export class CaptureController {
  constructor() { this.pending=new Map(); }
  clear(tabId) { this.pending.delete(tabId); }
  async capture(args,ctx) {
    const requested=args.timeout===undefined?DEFAULT_TIMEOUT:args.timeout;
    if(!Number.isInteger(requested)||requested<1||requested>20000||(args.focusEmulation!==undefined&&typeof args.focusEmulation!=='boolean'))throw fault('INVALID_ARGUMENT','Capture timeout must be 1–20000 ms; focusEmulation must be boolean.');
    const before=await ctx.checked();
    const previousCapture=this.pending.get(ctx.tabId);
    if(previousCapture)throw captureError('CAPTURE_IN_PROGRESS','A previous screenshot request is still pending in Edge. No additional capture was dispatched. Do not repeatedly retry.',{requestInFlight:true,startedAt:previousCapture.startedAt,tabActive:!!before.active,windowState:ctx.window?.state||'unknown'});
    const state=await ctx.debuggerState();
    const previousFocus=!!state.focusEmulationEnabled;
    let focusAttempted=false, failure, result, metadata;
    const details={backend:'renderer-surface',requestedTimeoutMs:requested,tabActive:!!before.active,windowState:ctx.window?.state||'unknown',pageVisibility:'unknown',documentReady:'unknown',pageHasFocus:null,focusEmulationRequested:args.focusEmulation===true,focusEmulationPreviouslyEnabled:previousFocus,requestInFlight:false};
    try {
      if(args.focusEmulation===true&&!previousFocus){
        await ctx.checked();focusAttempted=true;await ctx.cdp('Emulation.setFocusEmulationEnabled',{enabled:true});state.focusEmulationEnabled=true;
      }
      try { Object.assign(details,await withTimeout(ctx.captureState(),Math.max(1,Math.min(1000,ctx.deadline-Date.now()-500)),'CAPTURE_DIAGNOSTIC_FAILED')); } catch { details.pageVisibility='unknown'; }
      await ctx.checked();
      const available=ctx.deadline-Date.now()-(focusAttempted?2500:500);
      if(available<=0)throw fault('OPERATION_TIMEOUT','No command budget remains for capture and cleanup.');
      details.captureTimeoutMs=Math.min(requested,available);
      const pending={startedAt:Date.now(),promise:null};
      details.captureStartedAt=pending.startedAt;
      this.pending.set(ctx.tabId,pending);
      try { pending.promise=Promise.resolve(ctx.sendCapture({format:'png',fromSurface:true,captureBeyondViewport:false})); }
      catch(error){if(this.pending.get(ctx.tabId)===pending)this.pending.delete(ctx.tabId);throw error;}
      pending.promise.finally(()=>{if(this.pending.get(ctx.tabId)===pending)this.pending.delete(ctx.tabId);}).catch(()=>{});
      const capture=await withTimeout(pending.promise,details.captureTimeoutMs,'CAPTURE_UNAVAILABLE');
      await ctx.checked();
      if(typeof capture?.data!=='string'||!capture.data)throw fault('CAPTURE_UNAVAILABLE','Edge returned no PNG data.');
      metadata={...details,requestInFlight:false};result={mimeType:'image/png',data:capture.data,capture:metadata};
    } catch(error) {
      details.requestInFlight=this.pending.has(ctx.tabId);
      if(['ROUTE_STALE','BRIDGE_DISCONNECTED','OPERATION_TIMEOUT','INVALID_ARGUMENT'].includes(error.code))failure=error;
      else failure=captureError('CAPTURE_UNAVAILABLE',`Edge did not provide a renderer-surface screenshot: ${error.message} No OS window focus, restore, resize, or capture retry was performed.`,{...details,causeCode:error.code||'CAPTURE_ERROR',hint:'Use activate:true for explicit tab activation. A minimized, occluded, or off-desktop window may still lack a presented surface. focusEmulation:true changes page-visible focus/visibility; use only when appropriate for the task. It is an opt-in experiment, not a guaranteed fix.'});
    } finally {
      if(focusAttempted){
        try {await withTimeout(ctx.restoreCaptureFocus(previousFocus),2000,'CAPTURE_RESTORE_FAILED');state.focusEmulationEnabled=previousFocus;if(metadata)metadata.focusEmulationRestored=true;if(failure)failure.details={...(failure.details||details),focusEmulationRestored:true};}
        catch(error){
          if(failure)failure.details={...(failure.details||details),focusEmulationRestored:false,restoreError:error.message};
          else failure=captureError('CAPTURE_RESTORE_FAILED','Capture completed but its temporary page-focus emulation could not be confirmed restored. No image is reported as a successful capture.',{...details,focusEmulationRestored:false,restoreError:error.message});
        }
      }
    }
    if(failure){if(failure.details)failure.details.requestInFlight=this.pending.has(ctx.tabId);throw failure;}
    return result;
  }
}

# Paired Browser protocol v1

Implementation contract. Identifiers are opaque strings except Chrome window/tab IDs. HWNDs are decimal strings, never 32-bit integers. No implicit focus or last-focused fallback.

## Native discovery and transport

The C# helper exposes `discover` and `host`. Discovery returns Code/Edge top-level HWNDs, PID/process start time, title/class, desktop GUID, cloak/minimization state, and DPI-aware bounds. Empty desktop identities and unreadable process identities are not eligible. Discovery never focuses, moves, resizes, or restores windows.

The local broker uses an authenticated Windows named pipe, not TCP. Adapter requests are newline-delimited JSON `{id,method,params,auth}` and responses contain `{id,result}` or `{id,error:{code,message,details}}`. Lines are bounded to 16 MiB.

The native host bridges little-endian native-message frames (at most 1 MiB) to pipe JSON. It injects the authoritative launch origin and parent HWND, plus the user-local broker token. Binary stdin/stdout carry protocol data; diagnostics use stderr. Large extension results are chunked, never native control requests.

## Extension registration

Messages contain `{version:1,kind,bridgeId,profileId,epoch}`. The profile ID persists in extension storage; bridge and epoch identify the current connection. Hello registers the service-worker channel. Inventory lists explicit normal windows and tab metadata but grants no adoption authority.

A direct ordinary extension registration page sends `map` with window ID, tab ID, and nonce through one-shot native messaging. Its nonzero native parent HWND must match current Edge discovery and accepted inventory. Mapping rejects ambiguity. The worker waits for inventory acknowledgment before probing.

Registration creates at most one owned inactive pairing page per window. If no native view is attached, retain the page with an explicit activation/Retry instruction. Close only after a verified map acknowledgment. Reconnects invalidate old authority and never adopt another bridge's tabs.

## Broker routing and adapter APIs

`doctor` returns native windows and bridge/mapping state without opening tabs or focusing windows.

`editor.register {workspace,editorHwnd,instanceId}` binds workspace identity to a currently verified native editor identity. The optional UI companion invokes native `foreground-editor` only from a user command with stable focused-window checks. `editor.unregister {instanceId}` removes it. Broker restart forgets registrations.

`session.start {workspace,editorHwnd?,profileId?,windowId?,label?}` selects a unique verified editor and registered Edge mapping on the same nonzero desktop GUID. Exact workspace-title matching is a bootstrap; explicit editor HWND resolves ambiguity. Matching editor registrations take precedence, stale registrations fail closed, and duplicate live registrations require an explicit editor HWND. It never falls back to the last-focused browser. Sessions carry opaque handles and current native identities.

`session.list` reports active sessions. `session.end {sessionId,cleanup?}` closes only nonpinned owned tabs when cleanup is requested. Broker restart invalidates handles; client disconnection does not close deliverables.

`page.open {sessionId,url,background?}` creates a new owned tab in the explicitly routed window. `page.list` returns only owned/borrowed session pages. `page.adopt {sessionId,tabId}` explicitly borrows a same-window tab with an exclusive lease; borrowed tabs are never closed during cleanup. Pinning preserves owned deliverables.

The extension operations are `open`, `tabs`, `close`, `snapshot`, `evaluate`, `click`, `fill`, `select`, `screenshot`, `console`, `network`, `dialog`, and `activate`. Page operations require an opaque owned/borrowed page handle and an authorization envelope matching session/page/tab identity. Activation changes only the selected tab, never OS focus or desktop.

Before and after operations, rediscover native identities and verify actual tab/window membership. Changed desktop, PID, start time, bridge epoch, or tab window produces a stale-route error. In-flight user movement cannot be made atomic; report uncertainty without replaying mutations. Per-session queues and per-window activation queues serialize conflicting operations.

Input is disclosed as synthetic DOM events. Screenshot uses target-bound CDP PNG capture without viewport overrides or OS-window focus/restore fallbacks. Console/network buffers cover only observations after debugger attachment.

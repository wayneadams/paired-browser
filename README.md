# Paired Browser

Local Windows tooling that routes agent browser work to the real Edge window on the calling VS Code window's virtual desktop.

## Included

- **Native C# helper:** enumerates Code/Edge top-level HWNDs, desktop GUIDs, PID/start-time identity, cloak state, and DPI-aware bounds. Reads without focusing, moving, or resizing windows. Bridges Edge native-message frames to the local broker.
- **MV3 Edge extension:** explicit-window tab creation, direct native registration pages, DOM input, screenshots, console/network metadata, dialogs, and chunked results.
- **Shared Node broker:** authenticated Windows named pipe, explicit profile/window registration, fail-closed routing, session/page handles, exclusive tab leases, pinned deliverables, borrowed-tab protection, and mutation queues.
- **CLI and MCP adapters:** use the same broker and session rules.
- **Tests:** deterministic routing/ownership/lifecycle regressions, extension API mocks, real named-pipe RPC, real native-host processes, and an actual MCP SDK stdio client.

## Requirements and build

Windows 10/11 or compatible Windows Server desktop, Edge, Node 22+, and the .NET 9 SDK/runtime. The native project has no NuGet dependencies. The repository uses plain ES modules.

```powershell
npm ci
npm run build:native
npm run check
npm test
& ".\native\bin\Release\net9.0-windows\PairedBrowser.Native.exe" self-test
```

Native integration tests skip on non-Windows or without a built executable. Build first to run the complete suite. Nothing in dependency installation, the build, or the tests registers a native host or changes global MCP settings. The native host must be registered separately before loading the unpacked `extension` directory in Edge.

## Explicit native host installation

Run `powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1` to install dependencies, build the native helper, and register its user-level Edge native host. Then use Edge's **Load unpacked** on the `extension` directory.

The manifest's stable public key determines the extension ID automatically. No copying of extension metadata is required. The installer does not load the extension, start a broker, or edit global MCP configuration.

For separate generation or registration, run `.\scripts\setup-host.ps1` or `.\scripts\setup-host.ps1 -Register`. Generation writes only `artifacts/native-host.json`; registration uses only the current user's Edge native-host entry. `.\scripts\setup-host.ps1 -Unregister` removes that entry. Stop the broker and remove the unpacked extension separately when uninstalling.

## CLI workflow

Start the broker in a terminal that stays running:

```powershell
node .\src\cli.js broker
```

It writes `%LOCALAPPDATA%\paired-browser\broker.json` containing the pipe name and a random local authentication token. Its file ACL is restricted to the current Windows user. The pipe is not a TCP endpoint.

```powershell
$session = node .\src\cli.js session start --workspace "C:\Users\Administrator\workspace" | ConvertFrom-Json
$env:PAIRED_BROWSER_SESSION = $session.sessionId
node .\src\cli.js open https://example.com
node .\src\cli.js snapshot
node .\src\cli.js evaluate "document.title"
node .\src\cli.js pin
node .\src\cli.js session end
```

Every `open` creates a new session-owned tab. It does not replace the user's current page. `--foreground` activates the tab within its window, not the OS window or desktop. Use `--editor-hwnd` when folder-title inference is ambiguous, and `--profile` / `--window` to disambiguate eligible Edge mappings. `doctor` supplies current identities; do not hard-code old HWNDs.

Screenshot files are written only when explicitly requested with `--output`, never overwritten. Otherwise screenshots are returned as base64 JSON. Borrowing a user tab is explicit: `adopt <tabId>`. A borrowed tab has an exclusive lease; `close` releases it without closing it. `pin` preserves owned deliverables on normal session end. `session end --no-cleanup` releases broker handles without closing any tab.

## MCP configuration

`config/kilo.example.json` is an example. Merge it into the applicable Kilo configuration explicitly; no command edits it automatically. The broker must already be running. Set `PAIRED_BROWSER_WORKSPACE` per host workspace and use `PAIRED_BROWSER_EDITOR_HWND` for duplicate editor instances. Optional profile/window values disambiguate Edge candidates.

The 17 tools cover status, session lifecycle, owned pages, explicit adoption, snapshot/evaluation, synthetic click/fill/select, screenshots, console/network, dialogs, pinning, and activation. Concurrent first calls share adapter session creation. Stdio disconnection does not close deliverable tabs; session end is explicit.

## Routing and safety

Pairing verifies editor/Edge HWND, PID, process start time, nonzero desktop GUID, profile identity, bridge epoch, explicit browser window ID, and opaque session/page handles. Cloaked windows remain eligible. There is no current/last-focused-window fallback.

Routes are checked before and after dispatch. Session operations serialize; activation-sensitive operations serialize per window. Missing, ambiguous, moved, or stale identities fail closed. No mutating operation is automatically retried after timeout or disconnect. Borrowed user tabs and pinned deliverables are protected during cleanup.

Native registration uses an owned inactive pairing page in each normal window. If it has no attached native view, activate that pairing page and select Retry. It closes only after successful mapping; existing user tabs are not adopted or closed by pairing.

DOM input is synthetic. Snapshots are DOM approximations, not complete Playwright accessibility trees. Console/network observations begin at debugger attachment and are bounded metadata. Screenshots do not resize, restore, or focus windows as a fallback. A timeout can leave an action already performed; inspect its result rather than blindly repeating it.

Token authentication protects the local control endpoint from unauthenticated clients. Same-user processes holding the token are trusted. This is not a sandbox against malicious software running as your Windows account.

## Optional VS Code companion

`companion/` is a local UI extension. Run **Paired Browser: Register This Editor Window** from the focused editor. It uses native `foreground-editor` discovery, verifies stable Code focus, registers the workspace and a random editor-instance ID, and supplies `PAIRED_BROWSER_WORKSPACE` / `PAIRED_BROWSER_EDITOR_HWND` to newly created integrated terminals.

It does not change window titles or guess the foreground editor during agent tool calls. Broker registrations are memory-only; register again after a broker restart. Duplicate editor instances still require explicit instance context. The companion is optional and is not installed automatically.

Protocol details are in `PROTOCOL.md`.

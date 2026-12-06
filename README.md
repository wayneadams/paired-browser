# Paired Browser

Local Windows tooling that routes agent browser work to the real Edge window on the calling VS Code window's virtual desktop. When that desktop has no paired Edge window, version 0.3 can launch one new Edge window there and continue.

This repository contains the implemented native helper, broker, extension, CLI, and MCP server. Version 0.1 was installed and exercised in real Edge; version 0.2 adds richer interaction, forms, files, and navigation; version 0.3 adds opt-out automatic Edge launch and pairing. Newly added capabilities need an updated broker and an unpacked-extension reload before live use. Tests distinguish real native/pipe/MCP execution from mocked browser APIs.

## Included

- **Native C# helper:** enumerates Code/Edge top-level HWNDs, desktop GUIDs, PID/start-time identity, cloak state, and DPI-aware bounds. Reads without focusing, moving, or resizing windows, and can launch one new Edge window only after verifying that the editor's desktop is active and has no Edge window. Bridges Edge native-message frames to the local broker.
- **MV3 Edge extension:** explicit-window tab creation, direct native registration pages, DOM/CDP input, specialized forms, file assignment/chooser interception, scoped downloads, navigation, frames, state/network waits, virtualized lists, screenshots, console/network metadata, and chunked results.
- **Shared Node broker:** authenticated Windows named pipe, explicit profile/window registration, fail-closed routing, session/page handles, exclusive tab leases, pinned deliverables, borrowed-tab protection, and mutation queues.
- **CLI and MCP adapters:** use the same broker and session rules.
- **Optional VS Code UI companion:** user-command editor registration and workspace environment for subsequent integrated terminals. It does not guess the foreground window during agent tool calls.
- **Tests:** deterministic routing/ownership/lifecycle regressions, extension API mocks, real named-pipe RPC, real native-host processes, and an actual MCP SDK stdio client.

The browser engine is a new extension rather than a wholesale Agent360 fork. Its MIT source was inspected while implementing related capabilities; no source was copied. The 45-tool interface covers the requested interaction, form, file, navigation, and explicit static-document rendering groups but does **not** claim complete Agent360 or Playwright parity. Human-assistance, cookies/storage helpers, provider-token extraction, and Agent360 diagnostics are separate future work. See `THIRD_PARTY_NOTICES`.

## Requirements and build

Windows 10/11 or compatible Windows Server desktop, Edge, Node 22+, and the .NET 9 SDK/runtime. The native project has no NuGet dependencies. The repository uses plain ES modules to avoid an extra compile/deployment layer.

From this repository:

```powershell
npm ci
npm run build:native
npm run check
npm test
& ".\native\bin\Release\net9.0-windows\PairedBrowser.Native.exe" self-test
```

Native integration tests skip on non-Windows or without a built executable. Build first to run the complete suite. The normal native build is runtime-dependent; use a supported SDK to retarget or publish self-contained before moving to a machine without .NET 9.

Safe native discovery:

```powershell
& ".\native\bin\Release\net9.0-windows\PairedBrowser.Native.exe" discover
```

## Installation: explicit, reversible steps

Nothing in `npm install`, the build, or the tests registers a host or changes global MCP settings.

For a single installation command, run `powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1`, then use Edge's **Load unpacked** on the `extension` directory. The installer installs dependencies, builds the helper, and registers its user-level native host. It derives the extension ID automatically from the public key in the extension manifest. It does not load extensions, start a background broker, or edit MCP configuration. The detailed steps below also work when you have already built the repository.

1. Start the broker in a terminal that stays running:

   ```powershell
   node .\src\cli.js broker
   ```

   It writes `%LOCALAPPDATA%\paired-browser\broker.json` containing the pipe name and a random local authentication token. Its file ACL is restricted to the current Windows user. The pipe is not a TCP endpoint. A second broker cannot replace the live broker's token because persistence happens only after successfully binding the pipe.

2. Register the native host; no extension ID or Edge metadata needs to be supplied:

    ```powershell
    .\scripts\setup-host.ps1 -Register
   ```

   The script derives the unpacked extension's stable ID from `extension/manifest.json` and fills `allowed_origins` automatically. Without `-Register`, it only generates `artifacts/native-host.json`; it does not change the registry. With `-Register`, it creates only the user-level Edge host entry for `com.wayneadams.paired_browser`.

3. In your intended Edge profile, open `edge://extensions`, enable Developer mode, and **Load unpacked** using this repo's `extension` directory. You do not need to inspect or copy its ID. The manifest's public `key` keeps the ID stable when the directory moves or the extension is reloaded; keep that key unchanged.

4. Reload the unpacked extension. It attempts one inactive owned pairing page per normal window. If an inactive tab has no attached native HWND, that page remains with instructions. **Activate that pairing page and select Retry.** It closes only after successful native mapping. Your existing tabs are not adopted, closed, or focused by pairing.

5. Inspect registration:

   ```powershell
   node .\src\cli.js doctor
   ```

   Confirm the intended Code and Edge windows have the same nonzero desktop GUID, and that the Edge HWND has an extension `windowId` mapping under the intended `profileId`. Multiple candidates fail with `PAIR_AMBIGUOUS`; they never pick the last focused window.

Uninstall the host registration:

```powershell
.\scripts\setup-host.ps1 -Unregister
```

Then remove the unpacked extension in Edge and stop the broker. The script does not touch other extensions, user tabs, or global agent settings. `artifacts/native-host.json` and the user-local token file may be removed separately once nothing uses them.

### Automatic Edge launch (0.3)

When a session starts and no registered Edge window shares the VS Code desktop, the broker can launch **one new Edge window on that same desktop** and wait for the extension to pair it. The page operation that triggered session creation then continues normally.

Sessions started by the Claude desktop app pair with their own Claude window instead of a VS Code window. A popped-out session uses the window named after it; every other session uses the main Claude window.

Auto-launch is enabled by default in the MCP adapter. Disable it with `PAIRED_BROWSER_AUTO_LAUNCH=0` or `session start --no-launch`. It uses the already-running Edge profile, or the profile named by `PAIRED_BROWSER_EDGE_PROFILE_DIRECTORY` / `--edge-profile`; it never creates a new browser profile or user-data directory. Edge applies the profile choice when it starts a browser process. If Edge is already running in a different profile, close that instance first; otherwise Edge may route the new window to the running profile and no bridge may pair.

Safety boundaries:

- It runs only for `session.start`, and only when exactly one eligible VS Code editor is selected and **zero** registered Edge windows share its desktop.
- If an Edge window already exists on that desktop but is unpaired, it does not open a duplicate window. It returns `PAIR_MISSING` with the existing window details so you can activate its pairing page, reload the extension, or close it and retry.
- It verifies that the editor desktop is currently active before launching. Windows places new windows on the active desktop and Paired Browser does not switch desktops. If the editor is on a hidden desktop, the error is `EDITOR_DESKTOP_NOT_ACTIVE`.
- If Edge is already running only on another desktop, Windows may place the new window on Edge's existing desktop. The native helper detects the mismatch and returns `EDGE_DESKTOP_MISMATCH`; it does not move or close existing windows. Close or move Edge to the editor desktop, or retry when Edge is not running.
- It never moves, resizes, restores, focuses, or closes an existing user window. Edge may foreground the newly created window as it would any new window.
- The new window opens at `about:blank` and is paired by the extension. Its blank tab becomes an owned, non-pinned session page, so the session has a current page and cleanup closes it. A fallback can activate only that window's own pairing tab, never a user tab.
- Pairing is bounded (default 15 seconds, `PAIRED_BROWSER_PAIRING_TIMEOUT_MS`). Edge-window discovery after the launch command has a separate 15-second cap (`PAIRED_BROWSER_LAUNCH_TIMEOUT_MS`, 1–30 s). On timeout no session is created; the error reports whether a bridge connected, whether the extension saw the new window, the launched HWND, and the profile hint. The new window is left open for inspection.
- Concurrent session starts for the same desktop serialize, and the second start reuses the first mapping instead of launching twice.

### Updating an existing installation to 0.3

The extension key and native host name are unchanged. To enable automatic launch, build/replace the native helper, reload **Paired Browser Bridge** in `edge://extensions`, then restart the broker after checking that no agent operation is in flight, and reconnect Kilo's `paired-browser` MCP. Replacing `PairedBrowser.Native.exe` can fail while Edge keeps a native-host process running; close the relevant Edge windows or end that helper process first. Broker/extension reconnects invalidate old session/page handles without closing user tabs; start new sessions.

If Edge must stay open, build the broker-side helper side by side and point only the broker at it. The already-registered native host can remain the old binary because it only forwards native-message frames; the new broker-side helper is used for discovery and `launch-edge`.

```powershell
dotnet build .\native\PairedBrowser.Native.csproj -c Release -o .\native\bin\Release\net9.0-windows\v0.3.0
$env:PAIRED_BROWSER_NATIVE = (Resolve-Path .\native\bin\Release\net9.0-windows\v0.3.0\PairedBrowser.Native.exe)
node .\src\cli.js broker
```

Reload the extension and reconnect the MCP in either case.

The 0.3 extension advertises two internal operations, `internal_inventory` and `internal_pairing_activate`. They are broker-only and are not exposed as MCP tools or CLI methods. An older extension may still auto-pair in the common active-window case, but cannot be asked to refresh inventory or activate its own retained pairing page. `doctor` now also reports whether automatic launch is available, the launch and pairing timeouts, and the configured Edge profile directory.

## CLI workflow

### Targeted unpacked-extension reload

`reload-extension` uses Windows UI Automation to invoke only the **Reload** button of the exact extension ID on an explicitly leased Extensions manager tab. It supports unpacked extensions only. It does not permit browser-internal DOM evaluation, edit the address bar, focus or move Edge, switch desktops, restart the broker, or reload other extensions. The tab must be explicitly owned or borrowed by the calling session and remain in its verified paired window. If the manager is not active, the command can select it only when both browser inventory and native accessibility identify a single Extensions tab in that window. Ambiguous tabs require manual selection. This command does not create internal tabs or select arbitrary user tabs.

Build the new helper side by side while the registered native messaging host remains running:

```powershell
dotnet build native/PairedBrowser.Native.csproj -c Release -o native/bin/Release/extension-dev
node src/cli.js reload-extension <extension-id> --session <session-id> --page <leased-extensions-page-id> --expected-version <manifest-version>
```

The adapter prefers that side-by-side helper for this action only. `PAIRED_BROWSER_EXTENSION_NATIVE` can select another built helper. Add `--inspect` to read the requested card without reloading. A result reports the observed before/after manifest versions and whether Reload was invoked. An error after invocation has an uncertain mutation outcome; inspect before trying again. Browser permission prompts remain human decisions.

The corresponding MCP tool is `browser_reload_extension`; reconnect the MCP adapter to expose it. Neither a broker restart nor a Paired Browser Bridge extension reload is needed. The supported UI contract is English Edge's Extensions list with its native accessible Reload controls. Other layouts fail rather than using generic UI input. Reloading Paired Browser Bridge itself disconnects its route and invalidates session handles; this command does not silently reconnect or adopt the old tabs.

```powershell
$session = node .\src\cli.js session start --workspace "C:\Users\Administrator\workspace" | ConvertFrom-Json
$env:PAIRED_BROWSER_SESSION = $session.sessionId

node .\src\cli.js open https://example.com
node .\src\cli.js snapshot
node .\src\cli.js evaluate "document.title"
node .\src\cli.js pin
node .\src\cli.js session end
```

Every `open` creates a new session-owned tab. It does not replace the user's current page. `--foreground` means **activate the tab within its window**, not focus Edge or switch desktops. Reading and synthetic DOM operations normally use inactive tabs. For live screenshots, explicitly select the owned tab first as described below.

Use `--editor-hwnd` when folder-title inference is ambiguous. `--profile` and `--window` disambiguate multiple eligible Edge windows on one desktop. `doctor` supplies the live IDs; do not hard-code yesterday's HWND.

When no paired Edge window exists on the editor desktop, `session start` launches one by default. Use `--edge-profile "Profile 1"` when the bridge extension is loaded in a non-default Edge profile, or `--no-launch` to require an already-paired window. The launched window's blank tab is an owned session page; `open` still creates a separate page for the URL.

```powershell
node .\src\cli.js session start --workspace "C:\Users\Administrator\workspace" --editor-hwnd $EditorHwnd --profile $ProfileId --window $WindowId
node .\src\cli.js click "button[type=submit]" --session $SessionId
node .\src\cli.js fill "input[name=email]" "person@example.com" --session $SessionId
node .\src\cli.js screenshot --session $SessionId --activate --output ".\capture.png"
```

Screenshot files are written only when explicitly requested with `--output`, never overwritten. Otherwise screenshots are returned as base64 JSON. Borrowing a user tab is explicit: `adopt <tabId>`. A borrowed tab has an exclusive lease; `close` releases it without closing it. `pin` preserves owned deliverables on normal session end. `session end --no-cleanup` releases broker handles without closing any tab, useful after a stale/disconnected route.

The MCP `browser_screenshot` tool also accepts an optional `path`:

```json
{"pageId":"<owned-page-handle>","activate":true,"path":"scratch/render-check.png"}
```

Absolute PNG paths inside the session's workspace folders are also accepted. Relative paths use the first declared workspace folder; saved multi-root workspace files use their configured folders, not the workspace file's parent directory. Missing parent directories are created. Existing files are never overwritten, and paths that escape through traversal or junctions are rejected. The tool returns both the image and `savedPath`, `bytesSaved`, `width`, and `height` metadata. Without `path`, capture remains in memory as before. Filesystem validation does not freeze concurrent changes by other same-user processes.

Screenshot saving is implemented in the MCP adapter, not the Edge extension. Reconnect Kilo's `paired-browser` MCP to pick up the new parameter; no extension reload, native-host reinstall, or broker restart is needed for this change. Treat review screenshots as intermediates and delete them when the task is finished unless the user asked to keep them.

### Capture timeouts and off-desktop windows (0.2.1)

**Recommended live screenshot workflow: select the owned tab before capturing it.** Use `browser_activate` with the owned `pageId`, then `browser_screenshot` with that same `pageId`. Alternatively, request explicit tab selection in the screenshot call:

```json
{"pageId":"<owned-page-handle>","activate":true,"timeout":20000,"path":"scratch/render-check.png"}
```

This selects only the tab within its paired window. It does not focus, raise, restore, move, or resize the OS window or switch desktops. A tab can be selected while Edge remains DWM-cloaked on another Windows desktop. Do not treat cloaking alone as a reason to skip live capture or switch to a separate browser. These are caller instructions, not an automatic activation or retry: omitted `activate` still leaves tab selection unchanged. For the CLI, use `screenshot --activate`, or run `activate` for the same owned page first.

Capture has a dedicated 20-second default budget, still bounded by the broker's command deadline. Renderer painting does not guarantee that a compositor surface is presented. `CAPTURE_UNAVAILABLE` therefore remains possible after tab selection or with a longer timeout. Error details include tab activity, page visibility, timeout, pending-request status, and available native cloaking/minimization information. If the selected-tab capture still fails, report the limitation; do not rescue it by changing the OS window or desktop.

`focusEmulation:true` is an explicit experiment: it temporarily uses `Emulation.setFocusEmulationEnabled` for the owned page, captures its renderer surface, and restores the prior setting. It changes page-visible focus/visibility and can affect application behavior, but does not raise the OS window or override dimensions. It is not a verified cure for cloaked-window capture. Cleanup failure is reported instead of claiming normal screenshot success.

Timed-out native capture requests remain tracked until Edge settles them, the target closes, or the debugger detaches. A new capture of that target returns `CAPTURE_IN_PROGRESS` rather than stacking another request. Do not repeatedly retry a pending request. Making the paired window visible manually may allow it to finish; coordinated extension reload cancels the old debugger connection but invalidates existing agent handles.

We deliberately do not fall back to `captureVisibleTab`, `fromSurface:false`, window raising, or clipped beyond-viewport capture. Chromium's Windows `fromSurface:false` path reads the host HWND with `PrintWindow`; tab-switch races can capture unrelated tab pixels. Clipped beyond-viewport capture can temporarily change internal view metrics/preferences and may not restore them promptly after a timeout. Neither is a transparent, target-isolated fallback.

To activate the new capture code, reload the unpacked **Paired Browser Bridge** extension and reconnect Kilo's MCP. No new permissions, native-host registration, or broker restart is needed. Coordinate the reload with other agents because their old session/page handles become stale. These runtime reloads are not performed automatically.

Primary implementation references: Chromium [Page handler](https://github.com/chromium/chromium/blob/main/content/browser/devtools/protocol/page_handler.cc), [Windows snapshot backend](https://github.com/chromium/chromium/blob/main/ui/snapshot/snapshot_win.cc), and [focus-emulation handler](https://github.com/chromium/chromium/blob/main/content/browser/devtools/protocol/emulation_handler.cc). New timeout/pending/emulation behavior is automated-test verified. Selected-tab capture has the limited live evidence recorded below; it is not a guarantee for every cloaked window, minimized window, or site.

### Explicit static-document rendering

For an owned HTML brief, try the select-first live screenshot workflow above. Use `browser_render_document` only when a separately reloaded static document is acceptable, such as when live capture remains unavailable after tab selection. This is a separate mode, never an automatic fallback from `browser_screenshot`:

```json
{"pageId":"<owned-page-handle>","selector":"figure:nth-of-type(2)"}
```

The tool reads the document URL, viewport, device scale, scroll position, color scheme, reduced-motion/forced-colors preferences, locale, and timezone through the existing owned-page route. It launches a temporary **headless Edge** instance with an empty browser context, reloads the URL using screen media, waits for fonts and visible images, and returns a real PNG as an MCP image. It never activates, navigates, resizes, or attaches a new debugger to the live Edge tab. The worker closes after success, failure, or a bounded timeout (default 30 seconds).

Without a selector it captures the copied viewport and scroll position. `fullPage:true` captures the full document instead; `selector` and `fullPage:true` cannot be combined. A selector must match exactly one element. Optional `path` uses the same workspace-scoped PNG validation and no-overwrite behavior as screenshot saving. Oversized images are refused. Lazy images outside the selected viewport are not forced to load; `incompleteImages` reports images that are incomplete or broken in the reloaded document.

Results explicitly report `render.mode:"offscreen-document"`, `sourceReloaded:true`, `liveStateCopied:false`, and `authenticationStateCopied:false`, plus source/rendered URLs, dimensions, viewport, media settings, and browser version. This proves how a **separate loading of the document** renders. It does not copy cookies, authentication, modified live DOM, form values, open menus, or canvas state from the original tab. Dynamic content or redirects can differ. Use `browser_screenshot` when exact live-tab appearance is required; its cloaked-window limits are unchanged.

CLI equivalent, using an existing session and owned document:

```powershell
node src/cli.js render-document --session $SessionId --page $PageId --selector "figure:nth-of-type(2)" --output "scratch/figure.png"
```

The renderer uses the installed Edge binary through `playwright-core`; no browser download or persistent profile is used. `npm ci` installs the library. Reconnect the `paired-browser` MCP adapter to discover the new tool. **No broker restart, extension reload, new Edge permission, or native-host registration is required for this mode.** Existing live screenshot controls still have their separate extension-version requirement.

`node src/cli.js --help` lists commands. `rpc <method> --json <object>` exposes the protocol for local tooling; it is not an unauthenticated endpoint.

Examples of the expanded CLI:

```powershell
node .\src\cli.js click "button[type=submit]" --mode cdp --activate
node .\src\cli.js type "input[name=title]" "Original title" --clear --activate
node .\src\cli.js press-key Enter --activate
node .\src\cli.js hover ".menu-trigger" --activate
node .\src\cli.js double-click ".calendar-event" --activate
node .\src\cli.js scroll --selector "#below-the-fold"
node .\src\cli.js scroll --y 600
node .\src\cli.js set-date "input[type=date]" 2028-02-29
node .\src\cli.js combobox "input[role=combobox]" Danish English
node .\src\cli.js navigate https://example.com/next
node .\src\cli.js wait --text "Saved" --timeout 10000
node .\src\cli.js wait "#loading" --hidden
node .\src\cli.js frames
node .\src\cli.js extract-list "[role=listitem]" --max-rows 1000
node .\src\cli.js upload "C:\Users\Administrator\workspace\paired-browser\package.json"
node .\src\cli.js download https://example.com/report.pdf --filename "reports/report.pdf"
```

These assume `PAIRED_BROWSER_SESSION` is set as above. CDP input defaults to rejecting inactive tabs. `--activate` explicitly activates only the owned tab within its paired window, not the OS window/desktop. Successful event dispatch is not proof that a site handled the event; inspect the resulting page before repeating a mutation.

## MCP configuration

`config/kilo.example.json` is an example for this machine. Copy/merge the entry into the applicable Kilo config only when ready; no setup command edits it automatically. The broker must already be running. Existing Agent360 and `kilo-playwright` configuration is unchanged.

The MCP adapter derives the host workspace from `PAIRED_BROWSER_WORKSPACE`, not an arbitrary worktree directory. Set that value per host workspace. For duplicate editor instances, also set `PAIRED_BROWSER_EDITOR_HWND`, or register the instance through the companion. Optional `PAIRED_BROWSER_PROFILE_ID` and `PAIRED_BROWSER_WINDOW_ID` disambiguate Edge candidates. `PAIRED_BROWSER_AUTO_LAUNCH=0` disables automatic Edge launch; `PAIRED_BROWSER_EDGE_PROFILE_DIRECTORY` selects the Edge profile directory (for example `Default` or `Profile 1`) whose extension should pair. `PAIRED_BROWSER_PAIRING_TIMEOUT_MS` and `PAIRED_BROWSER_LAUNCH_TIMEOUT_MS` belong to the broker process, not the MCP adapter, and are bounded to 1–60 and 1–30 seconds respectively. Do not configure one fixed workspace globally and expect it to represent every VS Code window.

Available tools (45):

- **Routing/lifecycle:** `browser_status`, `browser_session`, `browser_open`, `browser_tabs`, `browser_adopt`, `browser_close`, `browser_pin`, `browser_activate`, `browser_get_new_tab`, `browser_switch_tab`.
- **Reading/debugging:** `browser_snapshot`, `browser_evaluate`, `browser_screenshot`, `browser_render_document`, `browser_console`, `browser_network`, `browser_dialog`.
- **Interaction:** `browser_click`, `browser_fill`, `browser_select`, `browser_type`, `browser_press_key`, `browser_hover`, `browser_double_click`, `browser_right_click`, `browser_scroll`, `browser_drag`, `browser_drop_data`.
- **Forms:** `browser_set_date`, `browser_set_combobox`, `browser_select_option`, `browser_check`.
- **Navigation:** `browser_navigate`, `browser_back`, `browser_reload`, `browser_list_frames`, `browser_select_frame`, `browser_wait`, `browser_wait_for_network`, `browser_extract_list`.
- **Files:** `browser_upload_file`, `browser_drop_file`, `browser_download`, `browser_downloads`, `browser_download_status`.

The first page operation creates one adapter session. Concurrent first calls share that creation. Stdio disconnection does not close deliverable tabs. Use `browser_session` with `action: "end"` to end explicitly. Restarting the broker invalidates all old handles and never adopts another agent's orphan tabs. If a page call fails with `SESSION_MISSING` (the broker no longer knows the handle, so nothing was dispatched), the MCP adapter forgets the handle and creates one new session once. It does not retry `ROUTE_STALE`, extension timeouts, or other mutation outcomes whose effect may be unknown.

## Optional VS Code companion

`companion/` is a separate local UI extension. For development, launch it using VS Code's extension-development mode, or package/install it yourself. It has not been installed by this work.

Run **Paired Browser: Register This Editor Window** from the focused editor. It uses a safe native `foreground-editor` read, verifies stable focus across capture, registers the workspace path and a random live instance ID, and sets `PAIRED_BROWSER_WORKSPACE` / `PAIRED_BROWSER_EDITOR_HWND` for newly created integrated terminals. It does not change `window.title` or use unstable proposed VS Code APIs.

The default repository path is the current user's `workspace\paired-browser`; change `paired-browser.repositoryPath` when moving the repo. `paired-browser.nodePath` chooses the local Node executable. Multi-root workspaces use the saved workspace-file path. Broker registrations are memory-only; rerun the command after broker restart. Different editor instances of the same workspace still require an explicit editor handle when the caller cannot carry window-instance context. Remote/worktree session-context propagation must be configured explicitly; arbitrary CWD inference is not a guarantee.

## Routing and safety rules

- Identity: editor HWND + PID + process start time, current desktop GUID, profile identity, fresh bridge epoch, Edge HWND identity, explicit browser `windowId`, and opaque session/page handles.
- Empty/nil GUIDs, helper windows, failed COM lookup, and unreadable process start time are not eligible. Cloaked windows remain eligible.
- No global current/last-focused window fallback. Live-tab operations do not switch desktops or move/resize/restore existing windows. `session.start` may launch **one new Edge window** on the editor's already-active desktop when no registered Edge window exists there and auto-launch is enabled; it does not launch a different profile or user-data directory. Only the explicit `browser_render_document` mode launches a disposable headless renderer; it does not use the real Edge profile or claim to capture live state.
- Before and after dispatch, verify native route identity. The extension verifies the tab's actual containing window before and after tab actions. An in-flight user drag cannot be frozen; errors report that the effect may have occurred.
- Duplicate window/tab inventory IDs and already-leased newly-created tab IDs are rejected. Mapping invalidation during native discovery prevents dispatch.
- Session operations serialize; activation-sensitive operations serialize per window. Borrowed/owned pages have exclusive leases. No blind retries of mutations after timeout or disconnect.
- New-tab claiming requires unique same-window opener provenance; it never adopts by recency. A popup of a borrowed user page stays borrowed and is protected from cleanup.
- Uploads require absolute regular files under the real workspace folder roots. Saved `.code-workspace` JSONC files are resolved from their declared `folders`, never their entire parent directory. Symlink/junction escapes, hardlinks, missing files, and directories are rejected. Same-user filesystem changes cannot be frozen between validation and browser assignment.
- Download tools track only explicitly initiated session-owned downloads and use opaque handles. They do not enumerate global download history, cancel user downloads, delete files, or change browser download preferences. Safe filenames are relative to Edge's Downloads directory.
- Form and list workflows have shared deadlines and stop issuing subsequent mutations after expiry. Timeouts cannot retract a command already in flight. Input cleanup may refuse to send a release after a tab moves or becomes inactive; the result is uncertainty, not an excuse to replay the press.
- All chained commands share a broker-supplied deadline. The extension also queues same-tab commands, rejects stale/disconnected native channels, and stops subsequent input after expiry, even if a broker caller has already timed out. Cleanup of this tool's object/interception state is not a repeated user action.
- A missing or ambiguous pair returns a diagnostic error. Session handles survive only for the broker lifetime. User tabs and pinned deliverables survive client disconnection.
- Diagnostic `doctor` exposes this local user's native windows and extension inventory. It is intentionally broader than a session-owned tab listing.

Local token authentication protects the control endpoint from unauthenticated pipe clients. Native-messaging manifests restrict which extension may launch the host. Same-user processes holding the token are trusted; this is not a sandbox against malicious software running as your Windows account. Scripts executed through `evaluate` are powerful page code and can trigger site popups/navigation; they are not a mechanism for bypassing routing or ownership.

## Known limits and live acceptance gate

**Verified automatically:** native discovery on this machine, C# framing/authentication/duplex tests, Node routing/ownership/concurrency tests, 45-tool MCP SDK discovery and scoped commands, CLI subprocess output, chunked screenshot transport, serialized frame/form/input/file DOM helpers, filesystem boundary checks, chooser guards, shared-deadline regressions, extension behavior against mocked Chrome/CDP APIs, and offscreen-render option/provenance/output/cleanup tests with an injected browser.

**Verified live for selected-tab capture (2026-10-18, extension 0.2.1):** an inactive owned test tab timed out after 10 seconds while its paired Edge window was cloaked. A fresh owned test tab was then explicitly selected inside that same cloaked window. Its live renderer-surface screenshot showed the newly added marker `9DBEE74D`; capture metadata reported `tabActive:true`, `pageHasFocus:false`, and focus emulation disabled. Native checks before and after showed the window remained cloaked, not minimized, with unchanged desktop and geometry. No window raising/restoring/moving/resizing or desktop switching was used. This validates the selected-tab workflow on one simple test page, not reliable capture across all applications or minimized windows.

**Verified live for offscreen document rendering:** actual MCP image delivery and CLI PNG saving of two figures from a static HTML brief using headless Edge 154.0.4258.37, at a copied 1527 × 1523 CSS-pixel viewport and 1.25 device scale. The paired Edge window was cloaked before and after both renders. Its desktop, geometry, owned pages, and source URL/title/scroll/viewport were unchanged. Both PNGs were visually inspected. This does not establish cloaked live-tab screenshot success.

**Verified live for automatic-launch placement (2026-10-25, extension 0.2.1):** `msedge.exe --new-window about:blank` launched from the active desktop created a new Edge window on the editor desktop (not cloaked) and the extension auto-paired it to the existing bridge in about six seconds without explicit activation. Closing that window removed its mapping. The 0.3 native helper also live-refused `EDGE_ALREADY_PRESENT`, `EDITOR_DESKTOP_NOT_ACTIVE`, and `EDITOR_MISSING` without launching, and passed 49 self-tests. Full broker auto-launch still requires the documented extension/broker restart, so it remains a live acceptance gate.

**Previously verified in live Edge (0.1):** automatic mapping of four existing Edge windows, scoped MCP open/read/evaluate, synthetic form fill/select/click on an owned test page, a real PNG capture from a hidden tab, and cleanup leaving existing tabs/window geometry unchanged. A foreground-window change was observed during that run; its cause was not isolated, so complete focus neutrality is not claimed.

**Not yet verified in live Edge (0.2):** newly added CDP input, chooser/file assignment, Downloads permission, advanced forms, frame targeting, waits, virtualized extraction, and popup claiming. Reload/permission approval and targeted live tests remain explicit gates. Automated mocks are not presented as live-site success.

**Not yet verified live (0.3):** the complete broker `session.start` auto-launch flow with the 0.3 extension and restarted broker. Placement/auto-pairing, native precondition refusals, and the 49 native self-tests were verified separately; run the restart steps above before relying on it.

The browser API primitives and Edge parent-window argument are documented, but an inactive extension tab may have no attached native view. The explicit active pairing page is the built-in fallback, not a claim that invisible registration always works.

Snapshots are DOM approximations, not full Playwright accessibility snapshots. Explicit CDP frame IDs enable DOM/evaluation targeting; selectors do not automatically traverse frames or shadow roots. Out-of-process iframe target sessions are not implemented: frame listing preserves available metadata, and unsupported frame execution returns a clear error. Coordinate CDP input and chooser clicks support the top frame only. Native/masked date inputs are supported, but custom calendar-picker navigation and `datetime-local` are not. Custom comboboxes require scoped ARIA options/readable selection evidence; arbitrary component structures are not guessed.

DOM click/fill/select/form/drop actions are disclosed synthetic events. CDP click/key/type/hover/drag indicate browser-protocol input, not an OS-focus or user-activation guarantee. Native Edge menus, OS file-picker automation, and reliable hidden-tab trusted input are not supplied. File drops use a discovered input or explicitly intercepted page chooser; they do not read files into synthetic `File` objects or upload directories. CDP attachment can display Edge's debugging warning and conflict with DevTools. Console/network history begins at attachment and is bounded metadata only. Screenshots remain viewport PNGs and fail with `CAPTURE_UNAVAILABLE` instead of secretly focusing/restoring Edge. File URLs require Edge file-access permission. Pinned-to-all-desktops windows are unsupported for strict pairing.

Virtualized list extraction reports measured boundary stability, caps, and deadlines. It cannot guarantee a site will not load more rows later; rows without stable keys are deduplicated by text and may merge identical entries. Download tracking covers explicit `browser_download` calls, not arbitrary site-triggered downloads attributed by global recency.

Suggested manual acceptance:

1. Pair two workspaces on different desktops while a third Edge window is last focused.
2. Run opens and snapshots through both CLI and MCP; all new tabs must remain in their paired windows. Existing third-window tabs must remain unchanged.
3. Pair duplicate titles/bounds; verify the native parent handle, not title guessing, selects each window.
4. Move a paired editor/Edge window or owned tab; old sessions must fail closed without moving it back.
5. Reload the extension, restart the broker/Edge, and verify stale sessions cannot reuse another session's tabs.
6. Borrow a user tab, pin a deliverable, end the session, and verify neither is closed.
7. Check active-tab, focus, snapped bounds, and hidden screenshot behavior separately. No fully invisible input guarantee is made.
8. On a desktop with no Edge window, run a first browser operation. Verify exactly one new Edge window appears on that desktop, pairs, and completes the operation; end the session and confirm the launch tab is closed. Repeat while the editor desktop is hidden and confirm `EDITOR_DESKTOP_NOT_ACTIVE` with no window launched.

Protocol details are in `PROTOCOL.md`. Upstream research: [Edge native messaging](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging), [Windows virtual desktop manager](https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/nn-shobjidl_core-ivirtualdesktopmanager), [extension windows](https://developer.chrome.com/docs/extensions/reference/api/windows), and [debugger API](https://developer.chrome.com/docs/extensions/reference/api/debugger).

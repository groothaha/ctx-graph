# Developing CtxGraph

Code comments are mostly Korean; this document and the user-facing docs are in English.

## Layout

| Path | What |
|---|---|
| `app/Sources/CtxGraph/` | SwiftUI app: `GraphStore` (state + SQLite), `GraphCanvas` (graph, cards), `Traces` (how links are drawn: pins, right-angle routes around cards, chevrons, the grid), `Flow` (link states), `Peek` (hover preview of a link), `Preview` (the inspector's next-message preview), `Viewport` (zoom and pan), `ListDrag` (dragging from the sidebar), `Spaces` (workspaces), `Panels` (sidebar, inspector), `Terminals` / `TermViews` (terminal tabs, splits, holders), `Onboarding`, `Settings`, `Theme` (color tokens, app language), `Models` (paths, layout constants, data types), `Backend` (SQLite wrapper, Python runner) |
| `app/Vendor/SwiftTerm/` | SwiftTerm v1.18.0 source, vendored so the app builds without Xcode (Metal shaders removed; small patches listed in `VENDORED.txt`) |
| `app/Fonts/` | D2Coding (OFL) for the terminal |
| `app/Localization/` | `en.py` (Korean key → English), `build_strings.py` (writes `en.lproj` / `ko.lproj`), `tools/` (coverage checks) |
| `bin/ctxgraph.py` | hooks, summaries, scanning, CLI — standard library only, Python 3.9+ |
| `bin/ctxpty.py` | terminal holder: keeps each tab's process alive across app restarts |
| `bin/ctx-skill*.md` | the `/ctx` skill templates |
| `crates/ctxgraph/` | the same backend in Rust (`ctxgraph` binary): same commands, database and output as `ctxgraph.py`, for macOS, Linux and Windows. The Mac app still runs `ctxgraph.py`; this is step 1 of the cross-platform app |
| `crates/ctxgraph-app/` | the cross-platform app (Tauri 2). `src/main.rs` reads the graph through the `ctxgraph` crate; `ui/` is plain HTML/CSS/ES modules (no Node): `store.js` (GraphStore + Flow), `route.js` (Traces: pins, right-angle routes, chevrons), `canvas.js` (grid, cards, ghosts, agent stacks, pan/zoom), `sidebar.js`, `inspector.js`, `en.js` (generated). `tools/` exports and checks translations |
| `plugin/`, `.claude-plugin/marketplace.json` | the Claude Code plugin and the marketplace that lists it (see below) |
| `tests/` | backend tests (unittest, standard library only) |
| `tools/` | `demo_graph.py` (made-up demo data), `compose_demo.py` (README GIF), `build_cli.sh` (the standalone CLI), `pin_plugin.py` (pins the plugin to a release) |
| `packaging/` | Homebrew cask |

## Architecture

No server. The app and the hook script share `~/Library/Application Support/CtxGraph/graph.sqlite` (WAL mode).

A *link* (`links(src, dst)`) means src's summary goes into dst; two links in opposite directions share both ways. The UI calls a link an *arrow* in menus, and draws it as a line with chevrons pointing the way context flows.

- **UserPromptSubmit hook** — if this conversation is a node, inject the summaries of its incoming links that it hasn't received yet as `additionalContext`: the full summary the first time, the delta when it is exactly one version behind, the full summary otherwise; a one-time notice when a link is removed. Budget: 9,000 characters. What was sent is recorded in `injections`. `ctxgraph.py preview <sid>` builds the same text without recording anything (`plan_injection` → `compose_injection`).
- **Stop hook** — if the conversation has outgoing links and its transcript grew, spawn one background `summarize-job`, which waits for 20 s of quiet and 2 min since the previous summary, then runs `claude -p --model haiku --no-session-persistence --setting-sources project --tools ""` with `CTXGRAPH_INTERNAL=1` (so the hooks don't run inside it and the user's settings/plugins don't apply). Incremental: previous summary + new messages → `<summary>` and `<delta>`.
- **SessionStart hook** (`resume`, `compact`) — forget what was received so the next message carries the full summary again.
- **Notification / Stop** — terminal-tab notifications via `term_events`.
- **PreToolUse** (`Edit|Write|MultiEdit|NotebookEdit`) — experimental work folders.
- Hooks never block a conversation: any error is logged and the hook exits 0. For conversations that aren't nodes the hook returns in ~45 ms.
- The app reloads the graph when the WAL file changes (≈0.2 s after a hook writes) and every 2 s; it rescans transcripts every 30 s.
- **Terminal holders** — each tab runs `ctxpty.py open`, which starts (or attaches to) a detached holder owning the pty. The holder keeps a 4 MB screen buffer and replays it when the app re-attaches; bells and OSC 777 notifications in the replay are ignored. Only closing the tab kills the holder.

### Database

`PRAGMA user_version` is the schema version. `SCHEMA_VERSION` in `bin/ctxgraph.py` and `Schema.version` in `Backend.swift` must match (a test checks). To change the schema, bump both and append a step to `MIGRATIONS`; each step runs inside `BEGIN IMMEDIATE` and sets the version. A database from a newer version is never written to: the CLI exits with code 3, hooks skip silently, and the app opens it read-only with a notice.

Since v2 a card's position lives in `placements(session_id, space, x, y)` — one row per workspace the conversation is shown in, so the same conversation can appear in several workspaces. `nodes` holds one row per conversation (summary, model, …); its old `space`, `x`, `y` columns are left over from v1 and only read as a fallback for a node without placements. Links are between conversations, not placements. Since v3 the names users give conversations live in `labels(session_id, label)` — per conversation, so they work outside the graph and survive removing a card; `nodes.label` is no longer used.

Tunables at the top of `ctxgraph.py`: `SUMMARY_MODEL`, `COOLDOWN` (120 s), `QUIET` (20 s), `TRANSCRIPT_BUDGET` (60,000 chars sent to the summarizer), `INJECT_BUDGET` (9,000).

## Building

**Recommended: Xcode**, the version in [`.xcode-version`](../.xcode-version) — CI builds with it. Any Xcode 15 or later (Swift 5.9+) usually works; if yours can't run that version, use the newest one your macOS supports. `build.sh` uses whatever `xcode-select -p` points to (switch with `sudo xcode-select -s /Applications/Xcode.app`, or for one build `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer ./build.sh`).

The Command Line Tools alone (Swift 5.9+) also work, without the 10+ GB Xcode download — but the newest SDKs can need SwiftUI's macro plugin, which only Xcode ships; `build.sh` then falls back as described below. When `.xcode-version` changes, update it to a version that the `macos-26` runners have (CI fails otherwise).

```sh
./build.sh                 # release layout → ~/Applications/CtxGraph.app
DEV=1 ./build.sh           # the app runs this checkout's bin/ directly (edits apply immediately — and the hooks point here)
OUT=/tmp/x/CtxGraph.app ./build.sh    # build somewhere else
./build.sh --check         # only check the prerequisites
./build.sh --prebuilt      # don't build: install the latest release (sha256 checked against the cask)
```

Before building, `build.sh` checks macOS 14+, the Command Line Tools (and offers to run `xcode-select --install` when it is run from a terminal), Swift 5.9+ and the Xcode license; it notes a missing Python 3.9+ or Claude Code, which the app needs at run time but the build doesn't. Messages are Korean when `LANG` is Korean. When the Swift toolchain changes it clears `app/.build` (the toolchain is recorded in `app/.build/.toolchain`), because a cache from another compiler fails with errors like *module compiled with Swift X cannot be imported*. Python is only used to regenerate the `.lproj` files; without it the committed ones are used.

If the build fails, `build.sh` goes down this list and stops at the first setup that works:

1. the setup that worked last time (`app/.build/.choice`);
2. the active developer tools (`xcode-select -p`);
3. when the error is the missing SwiftUI macro plugin: every installed Xcode — the `.xcode-version` one first, then newest first — through `DEVELOPER_DIR` for this build only (no `sudo xcode-select`);
4. then the older SDKs that come with the Command Line Tools, newest first;
5. run from a terminal, it offers to install the prebuilt release instead (`--prebuilt`; not with `DEV=1`).

An explicit `DEVELOPER_DIR` or `SDKROOT` turns steps 3–4 off. `tools/test_build.sh` checks this chain with a fake `swift` (CI runs it with `SKIP_SDK=1`). CI builds with the `.xcode-version` Xcode, the runners' newest Xcode, the default Xcode of macOS 15 and the Command Line Tools alone, on every push and once a week.

In the release layout the app unpacks `bin/` into `~/Library/Application Support/CtxGraph/bin` on launch (only when it changed), so the hook path stays the same when the app moves or updates. With `DEV=1`, `Info.plist` gets `CtxGraphSourceBin` pointing at this checkout.

If the build still fails:

| Symptom | Fix |
|---|---|
| `xcrun: error: invalid active developer path`, or `swift: command not found` | Install the Command Line Tools: `xcode-select --install` |
| `package … is using Swift tools version 5.9.0 but the installed version is …` | Swift is older than 5.9. Update the Command Line Tools in System Settings → General → Software Update (or `softwareupdate --list`) |
| `You have not agreed to the Xcode license agreements` | You have Xcode selected: `sudo xcodebuild -license accept`, or switch to the Command Line Tools with `sudo xcode-select -s /Library/Developer/CommandLineTools` |
| `plugin for module 'SwiftUIMacros' not found`, followed by many `'self' is immutable` / `cannot find '$…' in scope` errors | With only the Command Line Tools, the newest SDK's SwiftUI makes `@State` a macro whose plugin ships only with Xcode (seen with CLT 27.2, Swift 6.4). `build.sh` handles it (see the list above); if nothing works, install Xcode from the App Store or use `./build.sh --prebuilt`. To force a setup: `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer ./build.sh` or `SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk ./build.sh` |
| The old app keeps running after a rebuild | `build.sh` replaces the bundle but doesn't restart it. Quit CtxGraph and open it again — terminal tabs keep running and reattach |

The build needs no network: SwiftTerm is vendored in `app/Vendor/`. Known to build with Xcode 16.4 and 26.6, the Command Line Tools for Swift 5.9 and 6.3, and — through the SDK fallback — 6.4. `build.sh` prints the compiler output only when the build fails.

Python runtime: Homebrew's `python3`, then `/usr/local/bin`, then `/usr/bin/python3` *only if* `xcode-select -p` has a toolchain with Python (otherwise running it would pop up the developer-tools installer), then `~/.local/bin`. `CTXGRAPH_PYTHON` overrides.

## Tests

```sh
cd tests && python3 -m unittest discover -s . -t .
```

Each test gets a sandbox: a temporary `HOME`, a copy of the scripts, and a fake `claude` that answers summary requests with canned `<summary>` / `<delta>` and records its arguments. Your real `~/.claude`, graph and Claude login are never touched. The tests cover the injected text (golden files in `tests/golden/` — regenerate with `UPDATE_GOLDEN=1` and review the diff), preview == hook output, versions/deltas/unlinking/resume, summary scheduling, the hook installer (including paths with spaces), the schema and migrations, languages and the CLI.

The same suite runs against the Rust binary when `CTXGRAPH_BIN` points at it:

```sh
cd crates/ctxgraph && cargo build --release && cargo test --release
cd ../../tests && CTXGRAPH_BIN=$PWD/../crates/ctxgraph/target/release/ctxgraph python3 -m unittest discover -s . -t .
```

Three tests load `ctxgraph.py` as a module and are skipped in that mode; one (a running tool shell keeps a conversation awake) is skipped on Windows.

CI (`.github/workflows/ci.yml`) runs them on macOS with the system `python3` (3.9) and a current Python, runs them against the Rust binary on macOS, Linux and Windows, builds the Mac app and the cross-platform app (all three OSes), and checks for missing translations.

## Running a test instance

Never test against the app you're using. Build a copy, give it its own bundle ID and data:

```sh
OUT=/tmp/t/CtxGraph.app ./build.sh
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier io.github.groothaha.ctxgraph.test" /tmp/t/CtxGraph.app/Contents/Info.plist
codesign --force --sign - /tmp/t/CtxGraph.app
open -n -g --env CTXGRAPH_HOME=/tmp/t/data --env CLAUDE_CONFIG_DIR=/tmp/t/claude \
     --env CTXGRAPH_OFFSCREEN=1 --env CTXGRAPH_TEST_EVENTS=1 \
     --env "CTXGRAPH_TEST_ACTIONS=wait:3;;snap:/tmp/t/shot.png;;quit" /tmp/t/CtxGraph.app
```

Quit test instances by PID, not by name. Terminal tabs opened in a test instance keep running in their holders — close them (`closeall`) or `python3 -I bin/ctxpty.py kill --sock <socket>`.

| Environment | Effect |
|---|---|
| `CTXGRAPH_HOME` | data folder (the app and `ctxgraph.py` both honor it) |
| `HOME`, `CLAUDE_CONFIG_DIR` | where transcripts are scanned / which `settings.json` the hooks go into |
| `CTXGRAPH_BIN`, `CTXGRAPH_PYTHON` | script folder / Python to use |
| `CTXGRAPH_CLAUDE` | `claude` the backend runs (`agents --json`, summaries); the terminal uses `$HOME/.local/bin/claude` first |
| `CTXGRAPH_SLEEP_CHECK=2` | check idle conversations every 2 s instead of 5 min (first check after the same delay, at most 60 s) |
| `CTXGRAPH_OFFSCREEN=1` | put the window off screen (use `snap`, not screencapture) |
| `CTXGRAPH_WINDOW_SIZE=1100x680` | content size of the main window (with `OFFSCREEN`) |
| `CTXGRAPH_TEST_EVENTS=1` | accept mouse events posted to the PID (`CGEvent.postToPid`) and `<data>/snap-request` |
| `CTXGRAPH_OPEN_SETTINGS=1`, `CTXGRAPH_SETTINGS_TAB=hooks\|models\|keys\|terminal` | open Settings on launch |
| `CTXGRAPH_SELECT=<id prefix>`, `CTXGRAPH_SELECT_EDGE=<a>,<b>`, `CTXGRAPH_OPEN=<ids>`, `CTXGRAPH_NEW=<dir>` | select / open things on launch |
| `CTXGRAPH_EXPAND_AGENTS=1`, `CTXGRAPH_SELECT_AGENT=<id prefix>` | expand every agent badge / select a subagent on launch |
| `CTXGRAPH_SLOWMO=6` | slow the arrival animation down |
| `CTXGRAPH_MUTE_BELL=1` | log terminal bells to stderr instead of playing them |
| `CTXGRAPH_DEBUG=1` | debug log on stderr (`open --stderr <file>`) |
| `-AppleLanguages "(en)"` | run in English (`--args …`) |

`CTXGRAPH_TEST_ACTIONS` is a `;;`-separated script; each step waits 1.3 s first. Actions include `wait:<s>`, `snap:<png>`, `snapwin:<window title>|<png>`, `rec:<dir>|<fps>|<seconds>|<scale>` (records frames in the background), `fit`, `zoom:<factor>|<x>|<y>`, `hover:<x>,<y>` (pointer at window coordinates), `hoverev:<x>,<y>` (same, through a real `NSEvent`), `peek:<src>,<dst>`, `arrive:<src>,<dst>`, `hookrun:<json file>` (runs the hook with that input — "send a message"), `shell:<dir>`, `type:<text>`, `split:h|v`, `closeall`, `newspace:<name>`, `space:<name or index>`, `movenode:<id>|<space>`, `alsoshow:<id>|<space>`, `removenode:<id>`, the editing steps `tools/edit_parity.py` uses (`renamespace`, `movespace`, `add`, `addat`, `addto`, `position`, `unplace`, `link`, `unlink`, `dir`, `pending`), the settings steps `tools/settings_parity.py` uses (`setting`, `savemodel`, `delmodel`, `setkey`, `addplace`, `renameplace`, `removeplace`, `limited`, `strict`, `folder`, `settingsview:<json file>`), `view:<txt>` (dumps nodes per workspace), `quit`, and a few more in `Terminals.swift` (`runTestActions`).

## The README demo

```sh
python3 tools/demo_graph.py /tmp/demo --lang en      # made-up conversations in a fake HOME
mkdir -p /tmp/demo/data/bin && cp bin/* /tmp/demo/data/bin/
HOME=/tmp/demo/home python3 -I /tmp/demo/data/bin/ctxgraph.py install-hooks
open -n -g --env HOME=/tmp/demo/home --env CTXGRAPH_HOME=/tmp/demo/data --env CTXGRAPH_OFFSCREEN=1 \
     --env CTXGRAPH_TEST_EVENTS=1 --env CTXGRAPH_WINDOW_SIZE=1100x680 \
     --env "CTXGRAPH_TEST_ACTIONS=wait:3;;fit;;wait:0.5;;rec:/tmp/rec|10|15|1;;hoverev:689,236;;wait:2.6;;hoverev:470,610;;wait:0.6;;hookrun:/tmp/demo/send-frontend.json;;wait:8;;quit" \
     /tmp/t/CtxGraph.app --args -AppleLanguages "(en)"
python3 tools/compose_demo.py /tmp/rec docs/media/demo --lang en     # adds cursor + captions → .gif and .mp4
```

The hover coordinates depend on the layout; find a point on the line in a snapshot first.

## The cross-platform app (crates/ctxgraph-app)

Steps 2 to 4d of the plan: the same graph, inspector, workspaces and search as the Mac app, terminal tabs, the first-run setup (Claude Code hooks), graph editing, settings, putting idle conversations to sleep, and agents. Look and rules follow the Swift code file by file, so when you change how the Mac app draws or words something, change the matching JS module too.

```sh
cd crates/ctxgraph-app && cargo build --release      # Rust 1.94+; Linux also needs libwebkit2gtk-4.1-dev libxdo-dev librsvg2-dev
./target/release/ctxgraph-app                        # opens the window on your real graph
```

The UI is embedded at build time, so rebuild after editing `ui/`. To try it on made-up data, point it at `tools/demo_graph.py` output with `HOME=<dir>/home CTXGRAPH_HOME=<dir>/data CLAUDE_CONFIG_DIR=<dir>/home/.claude`.

Screen checks without a window:

- `ctxgraph-app --dump <file>` writes everything the window would load (snapshot, sessions, previews, agent details) as JSON. CI runs it on the demo graph on all three OSes.
- `CTXGRAPH_OFFSCREEN=1 CTXGRAPH_TEST_DUMP=<file>` runs the real app with nothing on screen; the page writes what it drew (sidebar text, cards, tags, path and pin counts, page errors) and the app quits. WebKit stops the timers of a page it thinks is hidden, so on macOS the window is ordered in fully transparent, click-through and off every display, with App Nap held off; on Linux and Windows it is simply never shown, which is why CI shows the window instead.
- Same start-up switches as the Mac app: `CTXGRAPH_SELECT=<id prefix>`, `CTXGRAPH_SELECT_EDGE=<src>,<dst>`, `CTXGRAPH_SELECT_AGENT=<prefix>`, `CTXGRAPH_EXPAND_AGENTS=1`, `CTXGRAPH_WINDOW_SIZE=1280x800`.
- Browser preview: serve `ui/` with the dump saved as `mock.json` next to `index.html` (or `?mock=<file>`); without `window.__TAURI__` the page reads that file instead of calling Rust.

Terminal tabs (`src/term.rs`, `ui/js/terms.js`, xterm.js vendored in `ui/vendor/xterm`):

- Double-click a card, or the inspector's *Open in Terminal* (⌘↩ / Ctrl+↩), continues that conversation with `claude --resume` in a tab on the right; `+` opens a plain shell (PowerShell on Windows). ⌘J / Ctrl+J shows or hides the pane.
- Each tab runs in a holder, `ctxgraph-app pty _hold`, the Rust port of `bin/ctxpty.py` in `crates/ctxgraph/src/pty.rs`: same socket folder, frame protocol and replay rules, so the Mac app and this app attach to each other's holders. Unix sockets on macOS and Linux, named pipes on Windows (the `.sock` file is then a marker holding the pid). Quitting the app only lets go; closing a tab is the only thing that ends its program.
- The tab list lives in `tabs-cross.json` in the app folder, separate from the Mac app's `tabs.json`. On start the app reattaches its tabs and adopts holders nobody shows (`attached` false). A tab another window is showing comes back as *open in another window* instead of being taken over.
- `cargo test --test pty` in `crates/ctxgraph` covers the holder (reattach with the screen, exit codes, ended-while-away, a program that can't start, and on Unix the same protocol against `ctxpty.py` both ways). `ctxgraph-app pty list|probe|kill|info` inspects holders; pass `--dir` or `--sock` for a test folder, never your real one while the apps run.
- Screen checks: `CTXGRAPH_TEST_ACTIONS="shell:<dir>;;type:<text>;;wait:<ms>;;open:<id prefix>;;click:<card button>;;close;;close!;;dump"` runs after the saved tabs are back (`close` asks first like ×, `close!` doesn't); the dump then includes every tab's state and buffer text. `CTXGRAPH_CLAUDE=<script>` stands in for `claude`. CI runs the restart gate on all three OSes: run 1 opens a shell and prints a marker, run 2 only starts, and the tab must come back attached with the marker on screen.
- Only the terminal on screen uses the WebGL renderer (box-drawing characters drawn to the cell, faster redraws); the others use the DOM renderer, so many tabs never mean many GPU contexts. Without WebGL everything stays on the DOM renderer. The browser preview fakes terminals from `mock.terms` (`saved`, `screens`, `exits`, `states`).

Hooks and first-run setup (`src/setup.rs`, `ui/js/setup.js`, the Mac app's `Onboarding.swift`):

- An empty workspace shows the start guide (Claude Code found → turn on context linking → put two conversations in the graph). With cards on the canvas, hooks that are off, partial or pointing at a missing program show a notice with *Turn on* / *Fix*. Settings (sidebar foot, ⌘, / Ctrl+,) has the Claude Code tab: hook state, on/off with a backup of `settings.json`, the `/ctx` skill, summary usage and the agent switches.
- Hooks run the `ctxgraph` CLI from `crates/ctxgraph`, never the app: Claude Code starts the hook on every message, and both backends know their hooks by the name `ctxgraph … hook` (`ctxgraph.py` for the Mac app), so neither adds a second set. The app looks for the CLI in `CTXGRAPH_CLI`, then next to its own executable (where a package puts it), then in `crates/ctxgraph/target/<profile>/` when run from the repository. Build both crates. On start it copies that CLI into the data folder (`bin/ctxgraph`, `bin\ctxgraph.exe` on Windows; replaced when its bytes differ) and the hooks and the `/ctx` skill run the copy, so they keep working when the app's folder is gone: an AppImage unmounts when it quits, macOS may run a downloaded app from a random path, updates and uninstalls replace the folder. On Windows the old copy is renamed aside first (a running program can't be overwritten) and removed on a later start. The `gate` job uninstalls the app (or lets the AppImage's folder go) before it runs the hook.
- When the Mac app's hooks are in and its script exists, this app counts context as on and leaves them alone; the Mac app likewise accepts hooks that run an existing `ctxgraph` program.
- Screen checks: `press:<CSS selector>` clicks anything, e.g. `press:#notices [data-act="hooks-on"]`; the dump includes `setup` (the status) and `onboarding` (the guide's text). CI turns the hooks on this way on all three OSes against a demo `CLAUDE_CONFIG_DIR`, then runs the command written to `settings.json` through bash (Git Bash on Windows) with the demo prompt and checks the linked conversation's summary comes back.

Graph editing (`crates/ctxgraph/src/edit.rs`, `src/edit.rs`, `src/menu.rs`, `ui/js/edits.js`, the Mac app's `GraphStore.swift`):

- Cards: drag from the list or double-click a row to add, drag to move, ⌘⌫ / Delete to remove (a card also shown in another workspace only leaves this one). Links: drag a card's ⊕ onto another card, drag an arrow's end to rewire, pick the direction in the arrow's inspector. Workspaces: `+` or ⇧⌘N / Ctrl+Shift+N, right-click to rename, reorder or delete; ⌃⌘↑↓ / Ctrl+PageUp/Down switches. ⌘T / Ctrl+T starts a new conversation. Right-click menus are native (`popup_menu`) with the Mac app's items.
- Every change is a list of ops sent to the `edit` command, which runs them in one transaction through `ctxgraph::edit` — the same SQL as `GraphStore.swift`, so the two apps can edit one database. Placement (free spot, nearest free spot, clamping to the world) is ported line by line from the Swift. A newer database is never written to.
- Screen checks: test actions name what to do, by id prefix — `newspace`, `space`, `renamespace`, `movespace`, `delspace`, `add`, `addat`, `addto`, `position`, `movenode`, `alsoshow`, `unplace`, `removenode`, `link`, `unlink`, `dir`, `label`, `pending` (same names and arguments as the Mac app's runner) — or how a person would: `drag:card|<id>|<dx>|<dy>`, `drag:link|<src>|<dst>`, `drag:end|<src>|<dst>|tail/head|<other>`, `drag:row|<id>|<x>|<y>` send real pointer events; `menu:<kind>:<target>|<item>|…` runs a menu item by key (`node`, `edge` `a>b`, `ghost`, `canvas` `x,y`, `space`, …); `dialog:<text>` / `dialog!` answer or cancel the name dialog; `fill:<selector>|<text>`, `key:<mods+key>`, `select:<id>`, `selectedge:<a>|<b>`. The dump gains `graph` (cards per workspace, links, labels, selection, inspector text).
- CI drags, links, rewires and uses the menus on all three OSes. On macOS it also runs `tools/edit_parity.py`: one sequence of edits on two copies of the demo graph, one in the Mac app and one in this app, must leave the same rows (workspaces by name, placements, nodes, links, labels, current workspace).

Settings (`crates/ctxgraph/src/settings.rs`, `src/prefs.rs`, `ui/js/settings.js`, the Mac app's `Settings.swift` and `GraphStore.swift`):

- The settings window (sidebar foot, ⌘, / Ctrl+,) has the Mac app's tabs: Claude Code, Models (default and summary model, profiles with *Test connection*, the orc alias import), API keys, Terminal (D2Coding or the system monospace font, text size, skip-permissions) and Folders (only once experimental features are on or a folder exists). ⌘= / ⌘− / ⌘0 (Ctrl elsewhere) change the terminal text size from anywhere, the open terminals included. D2Coding ships inside the app (`app/Fonts`, loaded through `term_font_data`), so the terminal looks the same on every OS.
- Everything is stored where the Mac app keeps it: the `settings` table (`skip_permissions`, `default_model`, `summary_model`, `term_font` = size, `term_face`, `or_small`, `or_vision`, `custom_base_url`, `experimental`, the agent switches), the `models` table, the `places` / `node_places` tables with each conversation's `write_limited` / `write_strict`, and `keys.json` in the app folder, readable by the user only (0600 on macOS and Linux). Changes go through the same `edit` command as graph edits (`setting`, `model.save`, `model.delete`, `place.add`, `place.rename`, `place.remove`, `node.limited`, `node.strict`, `node.folder`); keys through `set_key`, which never sends a key back to the page (`prefs_info` only says which are saved). Paths are stored the way `NSString.standardizingPath` writes them, so both apps find the same folder row.
- The inspector's *Work folder* section (each conversation's folders, *strict* sandboxing on macOS when experimental features are on) matches the Mac app's, including the notice when a running tab was opened with a different scope.
- The folder picker is `tauri-plugin-dialog` (the reason for Rust 1.94+).
- Screen checks: `settings:<tab>` opens the window on a tab, `settings!` closes it; `setting:<key>|<value>`, `savemodel:<id>|<name>|<provider>|<model>|<small>|<url>|<sort>`, `delmodel:<id>`, `setkey:<name>|<key>`, `addplace:<path>[|<id>]`, `renameplace:<path>|<name>`, `removeplace:<path>`, `limited:<id>|0/1`, `strict:<id>|0/1`, `folder:<id>|<path>|0/1` — the same names the Mac app's runner takes, where `settingsview:<file>` writes what it read. The dump gains `prefs` (what the window would show: models with whether each is ready, saved keys, folders with use counts, each conversation's sandbox key) and `termFont`.
- CI changes settings by clicking and typing in the window and the inspector on all three OSes, and checks the rows, `keys.json` and its mode, and that D2Coding loaded. On macOS `tools/settings_parity.py` runs one sequence of settings steps in each app on two copies of the demo graph: the rows must match, and each app must read the other's copy the same way it reads its own.

Idle conversations and agents (`ui/js/terms.js`, `ctxgraph::sleep`, the Mac app's `Terminals.swift` sleepIdle and `Agents.swift`):

- Settings → Terminal → *Put idle conversations to sleep* (off, or after 1 / 3 / 6 / 12 / 24 hours; `settings.sleep_idle_hours`, unset = off, shared with the Mac app). Every 5 minutes the page asks `sleep_candidates` (the core's `sleep-candidates`: Claude idle, no message for that long, no tool command, no schedule in the last 7 days) about the Claude tabs that aren't on screen and aren't marked *Keep Awake*, and ends their Claude. The tab (moon icon) and the card stay; showing the tab again resumes the conversation.
- Right-clicking a terminal tab (or Shift+F10 / the menu key) opens the Mac app's tab menu: new shell in this folder, show the folder, copy its path, select in the graph, *Keep Awake* (while sleeping is on; kept in `tabs-cross.json`), reopen, close.
- Agents: right-click a chip under a card for *Show Instructions and Report* / *Show Transcript*; the agent inspector has *Open Conversation* (the one that called it) and *Show Transcript*.
- Screen checks: `CTXGRAPH_SLEEP_CHECK=<seconds>` sets how often the page checks, `mark:<name>` records every tab's state into the dump's `marks`, `menu:tab:<id prefix>|<key>` and `menu:agent:<id prefix>|<key>` run menu items. `crates/ctxgraph-app/tools/fake_claude.py` stands in for `claude` (it answers `claude agents --json` with the conversations it has open), `tools/sleep_fixture.py` adds conversations whose ids differ in the first 18 characters (holder sockets are named by that prefix, as in the Mac app, and the demo ids share it), and `tools/demo_graph.py --agents` adds three subagents under *Frontend*. CI opens three conversations on all three OSes, marks one Keep Awake, sets a 3.6 s idle time, and checks that only the hidden, unmarked one sleeps and that showing it resumes it; then the agent menu and inspector.
- Undo for removals: removing a card (from the graph or from one workspace) or an arrow first copies the rows it will delete — edit step `snapshot` in the same transaction (`edit::snapshot`: `nodes`, `placements`, `links`, `node_places`, `injections`) — and `restore` puts them back (`INSERT OR IGNORE`, so rows made again since stay; links, delivery records and places whose other end is gone are left out; columns are checked against the table). The Mac app does the same in `GraphStore.snapshot` / `undo(_:)` and registers each removal with the window's `UndoManager` (Edit ▸ Undo "Remove «…»"); the notice's *Undo* restores the latest one directly and takes just that entry out of the undo manager, which groups everything registered in one event. The page keeps the last 20 in `edits.js` (⌘Z / Ctrl+Z outside fields and the terminal). Screen check step `undo` in both apps; CI removes a card with Delete and an arrow, undoes both (the notice's button, then Ctrl+Z) and requires every row of those five tables to match a run without edits; `tools/edit_parity.py` removes and undoes in both apps.
- First run: until the first link (`links` is empty in the whole database) both apps keep ⊕ on every card and show a tip at the bottom of the graph (one card: add another; two or more: drag ⊕). × writes the setting `link_hint` = `off` (in the app's settings whitelist), which both apps read. While linking or re-attaching, a label next to the pointer names both ends (`linkLabel` in canvas.js, `LinkLabel` in GraphCanvas.swift). On resize (the terminal pane opening, a smaller window) the graph fits again only if every card was fully on screen before and no longer is (`allInView`). The narrow-window sidebar drawer is Windows/Linux only (the Mac's split view has its own toggle). Screen check steps: `pane:on|off`, `linkdrag:<a>|<b>` (press a card's ⊕ and hold it over another card, with synthetic pointer events) and `linkdrop`; `look` adds `hint`, `handles` (⊕ opacity per card), `linkLabel`, `inView`, `pane` and `newConv`. CI runs the demo graph without arrows through all of it, and checks that × survives a restart. The Mac app has `linkdrag:<a>,<b>` / `linkdrop` for screenshots.
- Readability: `tools/check_contrast.py` (CI step "Colours keep their contrast") reads the light and dark tokens in `ui/css/app.css` and `Color.dyn` in `Theme.swift` and fails if lines, pins or the arrival wave drop below 3:1 on the canvas, if small text drops below 4.5:1, or if the two apps' line colours differ. Line tags and agent stacks grow as you zoom out so they stay at least 9 px on screen: `labelScale` (canvas.js, written to `--tk` on `#world`) and `Viewport.labelScale` in the Mac app, both `max(1, ceil(9 / (10.5 × zoom) × 10) / 10)`. Windows/Linux keyboard and screen reader: the conversation list is one Tab stop (roving `tabIndex` in sidebar.js, kept across the 2 s redraw, which also skips the DOM when nothing changed), Show text is a `<dialog>` opened with `showModal()`, `confirmBox` focuses Cancel, and a sender whose summary newly fails is announced (`sayFailures` in main.js; failures already there at start are not news). Screen check steps: `zoom:<z>`, `focus:<css>`, `keyat:<key>` (a keydown on the focused element); `look` adds `labels` (on-screen font px of each tag and badge), `rows` (`*` marks the Tab stop) and `focused`. CI step "Labels stay readable and the list is one Tab stop" checks 10.5 px at 100%, at least 9 px at 30%, one Tab stop, ↓ surviving a poll, and End.
- Seeing context move, as in the Mac app: hovering a line for 250 ms (or focusing its tag with Tab) opens the peek (`EdgePeek`/`PeekCard`: what the receiver's next message carries, its first lines, how old it is), placed where it covers the fewest cards. When a received version goes up between two reads (`noteArrivals` in `store.js`; not on the first read, not for records older than 15 s) a bright stretch runs along that line, the receiving pin fills with a ring, a live region says "«A» v3 went into «B»", and the line over the terminal tab (`ContextBar`: model, folder, each incoming context's state, what it sends to) shows *v3 arrived* for the sweep plus the afterglow. Reduced motion drops the wave. `CTXGRAPH_SLOWMO=<factor>` slows the wave for screenshots. Screen checks: `hover:<src>|<dst>` moves the pointer onto a line, `arrive:<src>|<dst>|<version>` plays an arrival without a hook, `arrival:<ms>` waits for a real one, `look:<name>` records the peek, the terminal line and what is moving into the dump's `looks`. While the hooks can't deliver anything (off with no plugin, or pointing to an old location; not when only some are missing) every line that would carry something is *paused* (`Flow.stage` in both apps: long grey dashes, hollow pin, the peek says why). CI starts that run with the hooks off, checks the paused line and the notice, turns them on from the notice, then opens *Frontend* in a tab on all three OSes, peeks at *Backend API → Frontend*, runs the real hook for Frontend and checks all of it.

Installers (CI job `package`, Windows and Ubuntu): a per-user setup `.exe` (NSIS, no administrator rights; English and Korean), a `.deb` and an AppImage, built with the Tauri CLI (`npx @tauri-apps/cli@2.13.1 build --bundles nsis|deb,appimage --config tauri.bundle.conf.json`). `tauri.bundle.conf.json` turns bundling on and adds the `ctxgraph` CLI as a bundled program (`externalBin`, which needs `binaries/ctxgraph-<target triple>[.exe]`, so build `crates/ctxgraph` and copy it there first); it isn't in `tauri.conf.json` because tauri-build copies bundled programs in at compile time, which every build would then need. Set `APPIMAGE_EXTRACT_AND_RUN=1` when the machine has no FUSE. The Mac download stays the Swift app. The AppImage's launcher points `PATH`, `LD_LIBRARY_PATH`, `PYTHONHOME`, `XDG_DATA_DIRS` and GTK's variables into the image, for the app's bundled libraries; every program the app starts (terminal holders and tabs, `claude`, the file manager, the restart after an update) gets `procs::host_env()` instead — the same environment with the image's entries taken out — because a system program loading the bundled libraries fails wherever the system's are newer (the gate checks what the stand-in `claude` received).

Updates (`src/update.rs`, `ui/js/update.js`): a copy installed with one of those installers looks for a newer version when it starts (after 8 s) and once a day, unless `settings.update_check` is `"0"`, in `latest.json` of the newest GitHub release (`plugins.updater` in `tauri.conf.json`, with the project's public key). A notice offers *Update and restart*; Settings → Updates has the switch, *Check now* and the version. The download is checked against the key before it is installed: on Windows the setup `.exe` runs in its passive mode and starts the new version, a `.deb` goes in through pkexec (else sudo), an AppImage file is replaced; then the app restarts. Off on macOS (the Mac download is the Swift app) and in copies the installer build didn't make (`tauri::utils::platform::bundle_type()` is unknown). Terminal holders run the data folder's copy of the CLI (`ctxgraph pty _hold`), not the app, so an update doesn't end the conversations in terminal tabs. `tauri.bundle.conf.json` sets `createUpdaterArtifacts`, so installer builds need `TAURI_SIGNING_PRIVATE_KEY` (+ `_PASSWORD`): releases use the project's key (repository secrets); the CI `package` job makes a throwaway key, points updates at `http://127.0.0.1:8765` and also builds the same app as 9.9.9. CI job `update` (setup `.exe`, `.deb`, AppImage) installs the first, serves the 9.9.9 one with a `latest.json`, and the app must press through the notice and come back as 9.9.9. Test step `update:wait` waits while an update installs.

The step-4 gate (CI job `gate`) runs on those installers: the setup `.exe` on Windows, the `.deb` and the AppImage on Ubuntu, each on a fresh runner with an empty data folder and nothing else of ours. Through the app it turns on context linking from the start guide, drags two conversations onto the graph (`tools/gate/fixture.py`), links them and summarizes one through a stand-in `claude` (`tools/gate/claude`, `claude.cmd`: shell and batch, no Python). Then the app goes away (the Windows uninstaller runs silently, the `.deb` is removed, the AppImage's temporary folder is already gone) and the hook command the app wrote, run as Claude Code would, must still bring the summary into the other conversation. On Linux a trap `python`/`python3` comes first on PATH and fails the job if called; on Windows PATH has no folder with a `python*.exe`.

Language: `CTXGRAPH_LANG`, else `settings.lang` (what the Mac app chose), else the OS language. The app never sets `CTXGRAPH_LANG` itself, because the backend stores that value in the shared `settings.lang`.

Translations come from the Mac app's table: `python3 crates/ctxgraph-app/tools/export_i18n.py` writes `ui/js/en.js` from `app/Localization/en.py` plus `tools/app_en.py` (strings only this app uses), and `tools/check_i18n.py` fails if a `t("…")` key in `ui/js` has no English. CI runs both.

## The Claude Code plugin (plugin/)

The repository is also a plugin marketplace (`.claude-plugin/marketplace.json`) listing one plugin, `ctxgraph`, at `plugin/`: hooks and `/ctx` without the app.

- `hooks/hooks.json`: the same five events as `install-hooks` (`HOOK_EVENTS` in `crates/ctxgraph/src/install.rs`), each running `sh "${CLAUDE_PLUGIN_ROOT}/scripts/ctxgraph" hook` (`hook-start` for SessionStart). Claude Code runs them with `sh` on macOS and Linux and Git Bash on Windows.
- `scripts/ctxgraph`: the launcher. It runs the CLI of the release named in `cli.lock`, kept as `plugin/<version>/ctxgraph` in CtxGraph's data folder, downloaded from GitHub and run only when its SHA-256 is the lock's. Hooks never wait: SessionStart starts the download in the background and the other hooks do nothing until it's there; any other command downloads first. While the app's hooks are in `settings.json` (`ctxgraph … hook`), the plugin's hooks do nothing, so a message is never injected twice. `CTXGRAPH_CLI` runs another CLI (for development). It isn't in `bin/`: Claude Code would put that on the Bash tool's PATH, and claude.ai refuses plugins with one.
- `skills/ctx/SKILL.md`: `/ctx` for every OS (the app's skill in `bin/ctx-skill*.md` is the Mac app's). With the plugin enabled (`enabledPlugins` has `ctxgraph@…`), `hooks-status` reports `plugin: true`, the cross-platform app counts the hooks as on, and `install-hooks` removes the app's own `/ctx` skill instead of adding it.
- `cli.lock` is written by `tools/pin_plugin.py` after each release (see Releasing); without it the plugin says no CLI is pinned yet.

Try it locally: `claude --plugin-dir plugin` with `CTXGRAPH_CLI=crates/ctxgraph/target/release/ctxgraph`. `tests/test_plugin.py` runs the launcher as Claude Code does against the CLI under test (served from this machine with a test lock), and CI's `cli` job also runs `claude plugin validate` on the marketplace and the plugin.

## Localization

Korean strings are the keys. After adding UI text:

1. Extract the keys the compiler actually uses (the output folder must exist): `mkdir -p /tmp/strings && swift build -c release --build-path /tmp/b -Xswiftc -emit-localized-strings -Xswiftc -emit-localized-strings-path -Xswiftc /tmp/strings`
2. `python3 app/Localization/build_strings.py /tmp/strings` lists missing translations and format-specifier mismatches; add them to `en.py` (plurals in `PLURALS`, context-dependent keys in `EXPLICIT`).
3. `app/Localization/tools/README.md` describes the per-occurrence check that finds text in plain `String` contexts (wrap those in `String(localized:)`).

The app's development region is `en`, so on a Mac whose languages include neither Korean nor English (for example only Japanese) the UI is English. Run in another language with `--args -AppleLanguages "(ja)"`.

The README exists in English, Korean, Japanese and Simplified Chinese (`README*.md`); when you change it, update all four. The guide and this document are English only.

The backend follows the app: the app passes `CTXGRAPH_LANG`, `ctxgraph.py` stores it in `settings.lang`, and hooks use it for summaries, injected text and messages (`tr(ko, en)`).

## Releasing

1. Bump the version everywhere it is stored: `CFBundleShortVersionString` (and the build number `CFBundleVersion`) in `app/Info.plist`, `VERSION` in `bin/ctxgraph.py` (a test checks these two match), `version` in `crates/ctxgraph/Cargo.toml` and `VERSION` in `crates/ctxgraph/src/lib.rs`, `version` in `crates/ctxgraph-app/Cargo.toml` and `crates/ctxgraph-app/tauri.conf.json`. Edit the plist as text — `PlistBuddy` re-sorts every key. Run `cargo build` in both crates so the lockfiles follow.
2. `cd tests && python3 -m unittest discover -s . -t .`
3. Write the release notes in `docs/releases/v<version>.md`.
4. Once `main` is green, push the tag `v<version>`. The `release` workflow (`.github/workflows/release.yml`) checks the tag matches `tauri.conf.json` and `Info.plist`, then builds:
   - the Mac zip `CtxGraph-<version>.zip`: the Swift app, built with `./build.sh` and the Xcode in `.xcode-version` on macOS 26 (arm64, ad-hoc signed);
   - the Windows setup `.exe` and the Linux `.deb` and AppImage (Linux on Ubuntu 22.04, so glibc 2.35 and later), signed for updates with the project's key from the repository secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`;
   - `latest.json` (`crates/ctxgraph-app/tools/release_manifest.py`), which stops the release if an installer is missing or was signed with a key other than the public key in `tauri.conf.json`;
   - the standalone CLIs the Claude Code plugin downloads (`tools/build_cli.sh`): `ctxgraph-<version>-universal-apple-darwin`, `-x86_64-unknown-linux-musl` (static, any glibc) and `-x86_64-pc-windows-msvc.exe` (C runtime built in), with `SHA256SUMS`. CI's `cli` job builds them the same way on every push and runs the backend suite against them.

   It makes a **draft** release with those files and the notes. A rerun of the workflow replaces the files of the existing draft.
5. Check the draft and publish it. Installed Windows and Linux copies see the update only after it's published: they read `releases/latest/download/latest.json`, so every release needs a `latest.json`.
6. Pin the plugin: `python3 tools/pin_plugin.py v<version>` downloads the published CLIs, checks each against `SHA256SUMS`, writes `plugin/cli.lock` and sets the plugin's version. Commit that to `main`: the plugin runs only files whose hash is in the repository, and `/plugin update` picks up the new version.
7. Homebrew: set `version` and `sha256` (the zip's SHA-256, shown on the release page and in the `mac` job's log) in `packaging/homebrew/ctxgraph.rb` and copy the file to the tap repository (`groothaha/homebrew-tap`, `Casks/ctxgraph.rb`).

The Mac app is ad-hoc signed, not notarized; users approve it once under *Privacy & Security* (or build from source). The Windows installer isn't code-signed either (SmartScreen asks once). The update signing key is kept by the maintainer outside the repository: without it, later versions can't be signed so that installed copies accept them, and everyone would have to reinstall by hand once.

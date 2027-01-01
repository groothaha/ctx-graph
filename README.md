<p align="center"><img src="docs/media/demo.gif" width="860" alt="A line from Backend API to Frontend: hovering it shows the summary that will flow next; sending a message in Frontend makes the update flow along the line"></p>

<h1 align="center">CtxGraph</h1>

<p align="center"><b>A desktop app that wires your Claude Code conversations together.</b><br>
Draw an arrow from A to B, and every message you send in B carries A's latest summary.</p>

<p align="center">macOS 14+ · Windows and Linux (beta) · Claude Code plugin · free & open source (MIT) · runs locally, no server<br>
English · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a> · <a href="README.zh-CN.md">简体中文</a></p>

---

You split work across Claude Code conversations — one for the backend, one for the frontend, one for the design review — and then spend your time re-explaining what was decided in the other window. CtxGraph turns those conversations into a graph:

- **A → B** — when you send a message in B, Claude also gets A's latest summary (the first time in full, afterwards only what changed).
- **A ⇄ B** — they share context both ways.
- Each line shows at a glance whether B already knows what A just decided: a filled pin where it enters B means up to date, a yellow line means a new summary is waiting.

It has built-in terminals, so you can open any conversation next to the graph and keep working. On the Mac it is a native SwiftUI app; on Windows and Linux it is a newer app (Rust + Tauri) with the same graph, arrows and summaries. If you only want the links, the [Claude Code plugin](#claude-code-plugin-any-os-no-app) gives you them and `/ctx` without the app.

## How it works

```
 conversation A ──(turn ends)──▶ Haiku summary v3 ──(your next message in B)──▶ conversation B
        Stop hook: schedule              UserPromptSubmit hook: inject as extra context
```

1. CtxGraph adds a few [Claude Code hooks](https://docs.claude.com/en/docs/claude-code/hooks) to `~/.claude/settings.json` (it backs the file up first and never touches your other hooks).
2. When a conversation that **sends** context finishes a turn, a background job waits until it has been quiet for 20 s (and at least 2 min since the last summary), then updates its summary with **Claude Haiku** — through your own Claude Code login (`claude -p`), folding in only the new messages.
3. When you send a message in a **receiving** conversation, the hook adds the summaries it hasn't seen yet as extra context: the full summary the first time, then just the delta. Nothing shows up in your chat; Claude simply knows.

Conversations that don't send anywhere are never summarized. There is no server: the app and the hooks share one SQLite file.

## How is this different from…

| | What it does | CtxGraph instead |
|---|---|---|
| [claude-mem](https://github.com/thedotmack/claude-mem) and other memory plugins | Record every session and bring relevant memories into later ones, automatically | Connects conversations that are running now, only along the arrows you draw. Each receiver gets only what changed since it last heard, and each line shows whether it is up to date. Memory of the past and wiring in the present work fine together. |
| Claude Code [agent teams](https://code.claude.com/docs/en/agent-teams) (experimental) | A lead session starts teammates for one task; they share a task list and message each other | Links the conversations you already have — started whenever, in any folder — and keeps them linked for as long as you like. |
| [GraphCode](https://github.com/scgopi/GraphCode) | Runs agent sessions as a graph of loops; an edge hands work off, sends a message or starts a session, across several agent CLIs | Doesn't orchestrate: the arrows carry context, not tasks. Claude Code only, for now. |
| Session managers — the Claude Code desktop app, [Conductor](https://www.conductor.build), [Nimbalyst](https://nimbalyst.com), [Claude Squad](https://github.com/smtg-ai/claude-squad) | Run many sessions side by side, often one git worktree each | Is about what those sessions know about each other. It has terminals too, but the point is the arrows. |

## Install

### Claude Code plugin (any OS, no app)

The links and `/ctx`, without the desktop app. In Claude Code:

```
/plugin install ctxgraph --marketplace groothaha/ctx-graph
```

(Before Claude Code 2.1.275: `/plugin marketplace add groothaha/ctx-graph`, then `/plugin install ctxgraph@ctx-graph`.)

Then, in any conversation: `/ctx link <name>` shares context with another conversation both ways, `/ctx from <name>` pulls its context in, and `/ctx links` lists every link and whether its receiver is up to date. The first command downloads the `ctxgraph` CLI for your system (about 8 MB) from this repository's releases; the plugin runs it only if its SHA-256 matches the one pinned in the plugin. Works on macOS, Linux (x86_64) and Windows (x64, with Git Bash — Claude Code's default shell there). You can add the app later to see the graph: both use the same data, and while the app's hooks are on, the plugin's stay out of the way.

### Mac

**Requirements:** macOS 14 or later, [Claude Code](https://claude.com/claude-code), and Python 3.9+ (the `python3` that comes with the macOS developer tools is enough — the app offers to install them if missing).

**Option 1 — download.** Get `CtxGraph-<version>.zip` from [Releases](https://github.com/groothaha/ctx-graph/releases), unzip, and move `CtxGraph.app` to Applications.
CtxGraph is **not notarized** (that needs a paid Apple developer account), so the first time macOS will refuse to open it. Open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** — or run:

```sh
xattr -dr com.apple.quarantine /Applications/CtxGraph.app
```

**Option 2 — Homebrew.** Same app, same first-launch step:

```sh
brew install --cask groothaha/tap/ctxgraph
```

**Option 3 — build from source** (no Gatekeeper prompt, ~1 min). Recommended: **Xcode** — the version in [`.xcode-version`](.xcode-version) is the one CI builds with; any Xcode 15 or later usually works. The Command Line Tools alone also work.

```sh
git clone https://github.com/groothaha/ctx-graph && cd ctx-graph
./build.sh            # → ~/Applications/CtxGraph.app
```

`build.sh` first checks what it needs (macOS 14+, the Command Line Tools, Swift 5.9+, Python, Claude Code) and offers to install the Command Line Tools if they are missing; `./build.sh --check` runs only that check. If it can't build — for example the Command Line Tools lack a plugin that the newest SDK needs — it tries your installed Xcode and older SDKs, and finally offers to install the prebuilt release instead (`./build.sh --prebuilt` does that directly). Details: [Building](docs/DEVELOPMENT.md#building).

### Windows and Linux (beta)

New in 0.2.0. CI installs it on Windows and Ubuntu and runs linked conversations through it on every change, but it has seen little use on real machines so far — please [open an issue](https://github.com/groothaha/ctx-graph/issues) if something doesn't work. Not in it yet: split panes, vertical tabs and notifications.

**Requirements:** [Claude Code](https://claude.com/claude-code). No Python.

- **Windows 10/11 (x64):** download `CtxGraph_<version>_x64-setup.exe` from [Releases](https://github.com/groothaha/ctx-graph/releases) and run it. It installs for your user only (no administrator rights). The installer isn't code-signed yet, so SmartScreen may say "Windows protected your PC": click **More info → Run anyway**.
- **Linux (x86_64, glibc 2.35+ — Ubuntu 22.04, Debian 12 and newer):** the `.deb` (`sudo apt install ./CtxGraph_<version>_amd64.deb`) or the AppImage (`chmod +x CtxGraph_<version>_amd64.AppImage`, then run it; it needs `libfuse2`, on Ubuntu 24.04 `libfuse2t64`).

It updates itself: when a new version is out it offers **Update and restart**, after checking the download against the project's signing key (Settings → Updates). To build it from source, see [The cross-platform app](docs/DEVELOPMENT.md#the-cross-platform-app-cratesctxgraph-app).

## First run

<img src="docs/media/onboarding.png" width="720" alt="First-run checklist: Claude Code found, turn on context linking, drop two conversations and link them">

The empty graph walks you through three steps: it finds `claude`, offers to **turn on context linking** (installs the hooks — you can turn them off any time in Settings → Claude Code), and then you drag two conversations from the sidebar onto the canvas.

## Using it

<img src="docs/media/graph.png" width="860" alt="Graph with four conversations; hovering the line from Backend API to Frontend shows the three changes that will go in with Frontend's next message">

- **Add conversations** — drag them from the sidebar, or right-click empty canvas → *Add Conversation Here*.
- **Link them** — drag the ⊕ on a card onto another card (or right-drag from a card). Drag back the other way for ⇄. Click an arrow to re-attach either end, flip it, or remove it.
- **Read the lines** — chevrons along each line point the way context flows. A grey line with a filled pin at the receiving end means *up to date*; a yellow line with a hollow pin means a new summary is waiting for the receiver's next message. Dashes mean a summary is scheduled or being written; red means it failed.
- **Peek** — hover an arrow to see exactly what will flow next (or what went in last).
- **Preview** — the inspector of a receiving conversation shows the exact text its next message will carry.
- **Keep working** — double-click a card to continue that conversation (`claude --resume`) in the terminal on the right. Tabs, splits (⌘D) and a vertical tab list are built in, and terminals keep running when you quit the app.
- **Workspaces** — keep separate graphs and terminal layouts (⌘1…9). The same conversation can sit in several workspaces, and arrows cross workspaces.
- **From inside Claude Code** — type `/ctx` (the app or the plugin installs it): `/ctx from <name>` pulls another conversation's context in, `/ctx to <name>` sends this one's out, `/ctx link <name>` shares both ways, `/ctx links` lists every link.

More in the [guide](docs/GUIDE.md) — arrow states, terminals, workspaces, models and keyboard shortcuts.

## Privacy and cost

- Everything stays on your computer: transcripts are read from `~/.claude/projects`, the graph lives in CtxGraph's data folder (Mac `~/Library/Application Support/CtxGraph/`, Windows `%APPDATA%\CtxGraph`, Linux `~/.local/share/ctxgraph`). No telemetry, no account.
- The only thing sent anywhere is the summary request, which goes to Anthropic through your own Claude Code login — so it **counts toward your Claude Code usage** (Settings → Claude Code shows how many summaries ran today / this week). You can switch the summary model to an API key (Anthropic, OpenRouter or any Anthropic-compatible endpoint) instead.
- Only conversations with an outgoing arrow are ever summarized, and only their new messages.
- The Windows and Linux app asks GitHub for the newest release when it starts and once a day; turn that off in Settings → Updates. The plugin downloads its CLI from GitHub once per version and never checks otherwise.
- In-app terminals start Claude Code with its normal permission prompts. *Run Claude without permission prompts* (`--dangerously-skip-permissions`) is an opt-in in Settings → Terminal.

## Turning it off

Settings → Claude Code → **Turn off (remove hooks)**. Only CtxGraph's hooks are removed; your other hooks and settings stay. From a terminal:

- Mac: `python3 -I ~/Library/Application\ Support/CtxGraph/bin/ctxgraph.py uninstall-hooks`
- Windows: `%APPDATA%\CtxGraph\bin\ctxgraph.exe uninstall-hooks`
- Linux: `~/.local/share/ctxgraph/bin/ctxgraph uninstall-hooks`

The plugin: `/plugin disable ctxgraph@ctx-graph` (or `/plugin uninstall ctxgraph@ctx-graph`).

To remove everything, also delete the data folder (it also holds the plugin's CLI). On Windows and Linux, turn it off before you uninstall the app: the hook program lives in the data folder, so Claude Code keeps using it after the app is gone.

## FAQ

**Does it work with Codex, Gemini CLI or Cursor?** No — CtxGraph is built for Claude Code (its hooks, transcripts and `--resume`). Models from OpenRouter or other Anthropic-compatible APIs work, because they run inside Claude Code.

**Why hooks and not an MCP server?** A hook injects the context automatically on every message; with a tool, Claude would have to decide to call it.

**Does it slow Claude Code down?** For conversations that aren't in the graph the hook exits in about 45 ms. Summaries run in the background after a turn ends.

**Windows / Linux?** Yes, as a beta since 0.2.0 — see [Install](#windows-and-linux-beta).

**Plugin or app?** The plugin is the links and `/ctx`. The app adds the graph you can see and edit, the line states and previews, and built-in terminals. They share the same data, so you can use both.

## Documentation

- [Guide](docs/GUIDE.md) — everything the app does, with shortcuts
- [Development](docs/DEVELOPMENT.md) — architecture, building, tests, the isolated test harness, localization, releasing

## License

MIT — see [LICENSE](LICENSE). Includes [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm) (MIT) and the [D2Coding](https://github.com/naver/d2codingfont) font (SIL OFL 1.1); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

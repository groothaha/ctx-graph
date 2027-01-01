---
name: ctx
description: CtxGraph context links between Claude Code conversations — add the current conversation, link or unlink it with other conversations, list the links and check whether each receiver is up to date. Use when the user types /ctx or asks something like "link this conversation with the ○○ conversation" or "bring in what the ○○ chat decided".
---

# ctx — linked conversations

CtxGraph treats Claude Code conversations as nodes and links as context flow.
**Links have a direction**: with S → T, every message sent in T carries S's latest summary (made with Haiku), added by this plugin's UserPromptSubmit hook. Arrows both ways (⇄) mean the two conversations share context.

Run every command below as:

```
sh "${CLAUDE_PLUGIN_ROOT}/scripts/ctxgraph" <command>
```

The first command may download the ctxgraph CLI (about 8 MB, checked against a pinned SHA-256) and say so; that happens once per version. The current conversation is `current` (the CLI reads `$CLAUDE_CODE_SESSION_ID`).

## Commands

| User input | Command |
|---|---|
| `/ctx` or `/ctx status` | `status current` |
| `/ctx links` (every link and whether it is up to date) | `links` |
| `/ctx add` | `add current` |
| `/ctx from <query>` (bring that conversation's context here) | `link "<query>" current` |
| `/ctx to <query>` (send this conversation's context there) | `link current "<query>"` |
| `/ctx link <query>` (share both ways) | `link current "<query>" --both` |
| `/ctx unlink <query>` (remove both directions) | `unlink current "<query>" --both` |
| `/ctx remove` | `remove current` |
| `/ctx find <query>` | `scan --json --q "<query>" --limit 10` |
| `/ctx scope` (this conversation's work folders) | `scope current` |
| `/ctx spaces` (workspaces) | `spaces` |
| `/ctx open` | see "The app" below |

- `<query>` is a session ID, an ID prefix (4+ characters), or words from the title or first message. If several conversations match, the CLI prints the candidates (first 8 characters of the ID + title) and exits → show them to the user, let them pick, and run again with the ID prefix.
- If the user says "link it with ○○" without a direction: "use ○○'s context" or "bring in ○○" means `from`; "each other" / "together" means `link` (both ways). When unclear, use `from` — the result line shows the direction (←/→/⇄), so just pass it on.
- `link` adds both conversations as nodes, and if the sending side has no summary yet it makes one in the background (tens of seconds). Tell the user in one line that the context comes in from the next message once the summary is ready.
- Report results in one or two lines, in the user's language.

## How context moves

- The first message after linking gets the other conversation's full summary; after that only what changed. Right after a resume or compaction, the full summary again.
- A summary is updated when a turn ends in a conversation that sends context (has an outgoing link): after 20 s of quiet and at most every 2 minutes. Conversations that send nowhere are never summarized. Summaries count toward the user's Claude Code usage.
- Everything stays on this computer: one SQLite file in CtxGraph's data folder (macOS `~/Library/Application Support/CtxGraph/`, Windows `%APPDATA%\CtxGraph`, Linux `~/.local/share/ctxgraph`), log `ctxgraph.log` there.

## The app

CtxGraph also has a desktop app that shows the same graph (drag to link, summaries, built-in terminals, workspaces): https://github.com/groothaha/ctx-graph#install. For `/ctx open`: on macOS run `open -a CtxGraph`; on Linux `ctxgraph-app`; on Windows tell the user to open CtxGraph from the Start menu. If it isn't installed, give the link above.

Work folders and workspaces are set in the app; `scope current <placeID…>` and `places` (JSON) work from here too. Links across workspaces still carry context.

To turn the plugin off: `/plugin disable ctxgraph@ctx-graph` (links and summaries stay; nothing is injected while it's off).

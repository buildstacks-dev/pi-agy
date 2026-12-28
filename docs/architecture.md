# Architecture

This extension lets Pi use Google's Antigravity agent without asking Pi to
become a Google model client. It does that by delegating to the Antigravity CLI, `agy`.

| Name | What it is |
|---|---|
| **`agy` CLI** | The `agy` program installed on your machine. It owns the agent loop, the tools, the model choice and the permission policy. |
| **ACP** | The [Agent Client Protocol](https://agentclientprotocol.com) — JSON-RPC over a program's standard input and output. It is the interface `agy acp` offers to other programs, and the only interface this extension uses. |

The extension never performs an OAuth flow and
never receives AGY credentials.

## The shape of it

```
You ── chat ──> Pi ── latest message ──> this extension ── ACP ──> agy acp
                  ^                                                    |
                  └────── reply text, tool activity, ──────────────────┘
                           permission questions
```

Pi stays the surface you type into. AGY stays the agent that does the work.
The extension is the adapter between Pi's provider interface and ACP, and it
is deliberately thin: it forwards one user message at a time and renders what
comes back.

## What runs, and who owns what

When you pick an `agy/` model, the extension starts the installed `agy` binary
as `agy acp` in your project folder. Nothing is patched, wrapped at the binary
level, or reimplemented — it's the same program you'd run yourself.

That split decides who controls what:

- **AGY controls** the model, the agent loop, which tools exist, what Auto /
  Default / Plan mean, and when to ask for permission. Your AGY settings and
  your `agy login` session apply, exactly as in a terminal.
- **Pi controls** the conversation view, the `/model` list, and the dialog it
  shows you when AGY asks for permission.
- **This extension controls** only the transport: starting and stopping the
  process, speaking ACP, and translating between ACP events and Pi events.

Because AGY runs its own tools, Pi's system prompt, Pi's tools and Pi's
permission or auto-mode settings do not reach it. It
is also why the README's warning exists: in Auto mode, AGY can act without
asking, and Pi can only relay a question when AGY chooses to ask one.

## A turn, step by step

1. You send a message in Pi with an `agy/` model selected.
2. The extension takes your latest message. Earlier Pi messages are sent
   only as restored context when AGY is missing them (see below); Pi's
   system prompt and Pi's tool definitions are never sent.
3. If no session is running, it starts `agy acp`, performs the ACP
   `initialize` handshake, then either reopens the stamped session with
   `session/load` or opens a new one with `session/new`, and sets the
   mode (and model, if you picked a specific one) with
   `session/set_config_option`. AGY must confirm both before anything is
   prompted — if it reports a different mode or model, the turn fails rather
   than running under settings you didn't choose.
4. Your message goes out as a `session/prompt`: one text block, plus an ACP
   image block for each image you pasted. AGY advertises
   `promptCapabilities: { image: true }` in its ACP handshake, so images
   travel over the wire as base64 blocks — they aren't saved to a file first.
5. AGY streams `session/update` events back. Text chunks become Pi text;
   each tool call becomes a one-line activity entry (`AGY · <title>`), marked
   `(failed)` if AGY reports failure, and kept separate from the reply text.
6. If AGY wants permission, it sends `session/request_permission`. The
   extension shows you the actual action — for a command, the command line
   and its parameters — with **Reject once** first and **Allow once** second.
   It answers by ACP option *kind*, never by trusting the label on a button,
   because labels can lie. Anything unclear, oversized, duplicated, or asked
   with nobody available to answer is cancelled rather than approved.
7. The turn ends with AGY's stop reason and, when AGY reports it, token usage.
   AGY does not report cost, so Pi shows zero.

## Sessions and memory

AGY remembers a running session, so follow-up messages build on earlier ones
even though Pi only sends the latest message each time. That memory belongs
to the AGY session, not to Pi's conversation.

The CLI you type into and ACP are two front ends to AGY: one for a human,
one for a program. A program connects, calls `session/new`, and AGY returns
a session ID; every later prompt, update and permission question carries
that ID, so AGY knows which conversation it belongs to. A second program —
or a second Pi — gets its own connection and its own session, and the two
never see each other. (One connection can in principle host more than one
session; this extension uses one process with one session.) Talking to `agy`
in a terminal is another conversation again, separate from Pi's.

### Keeping AGY in step with Pi

Each AGY reply appends a small stamp to the Pi session (a Pi custom entry,
never sent to a model): the AGY session ID, how many turns that session
has had, and how many Pi turns it covers. A turn stopped with Escape is
stamped too, because AGY keeps the message it was given.

When a turn starts without a usable live session, the extension reopens
the stamped session with `session/load`. AGY replays its history as
`session/update` notifications while no prompt is running; the extension
counts the replayed turns and drops the updates, so nothing old reappears
in Pi and no permission is asked again. A turn can replay as
text, tool call, text, so tool calls never start a turn. Counting allows
for image-only turns, whose user message AGY does not replay. A later
stamp for the same AGY session elsewhere in Pi's session tree also shows
that AGY is ahead. Then:

- **In step** (counts match, Pi no further ahead): continue in that session.
- **AGY is behind** (Pi has turns AGY never saw, for example from another
  model): the missed exchanges are prepended to the latest message in the
  same session; if they don't all fit in about 16,000 characters, only
  the most recent ones are sent.
- **AGY is ahead** (its count differs from the stamp, including after it
  shortened its own history, or Pi went back in the tree): start a new
  session. A new session is sent the first message plus as many recent
  exchanges as fit in the same limit, in the same prompt as the latest
  message — what each side wrote, one line per tool call, no tool results,
  thinking or older images, and no summaries. AGY is told to check the
  files first, because going back in Pi doesn't undo file changes. If
  the newest exchange is too long on its own, its middle is cut and marked.
- **Can't reopen** (no stamp, Pi compacted the chat after the stamp, or
  AGY no longer has the session): a new session, as above. After a
  compaction, Pi's summary takes the place of the first message.

Changing the model or mode reopens the same session and sets the new
values there; AGY confirms them as usual.

Whenever the AGY session in use is missing part of the chat, a notice
built from what was actually sent stays on screen above the editor in
the TUI. Where there is no screen (`pi -p`, Projects), it's the first line
of the reply instead. Any failure while reopening or restoring falls back
to sending the latest message on its own — restoring context must never
stop a message reaching AGY. The one exception is safety: if the old AGY
process can't be confirmed gone, no second one is started. The full design, with the reasoning and the
AGY behaviour it relies on, is in [context-sync.md](context-sync.md).

## Processes and cleanup

Two helper layers sit between Pi and AGY:

- `src/wire.ts` speaks ACP/JSON-RPC to a watchdog process and enforces one
  outstanding request at a time, an 8 MB line limit, and a 15-second startup
  timeout (prompts themselves are not timed out).
- `src/watchdog.ts` is a small detached Node process that actually spawns
  `agy acp` in its own process group. It learns that Pi has died through the
  Node IPC channel closing — which happens even if Pi is killed with
  SIGKILL — and then terminates the whole AGY process group, escalating to
  SIGKILL until no member remains. Session shutdown takes the same path.

So closing Pi, or Pi dying, does not leave an `agy` running behind you.

## What the extension sends AGY, and what it doesn't

AGY is started with an explicit list of environment variables: `HOME`,
`PATH`, `LANG`, proxy and certificate settings if you have them, and on Linux
the session-bus variables it needs to find your sign-in (plus
`SSH_CONNECTION`, which AGY uses to select its headless profile). The
[README](../README.md#what-agy-gets-from-your-environment) names them all.
Anything not on the list, including API keys, tokens and `SSH_AUTH_SOCK`, is
not passed on.

`PATH` is yours, minus empty and relative entries, because those would let
the project folder supply programs. `/usr/local/bin`, `/opt/homebrew/bin`,
`/usr/bin` and `/bin` are added at the end if missing.

`environment()` in `src/launch.ts` builds the list, and it runs twice: in Pi
to start the watchdog, then in the watchdog to start AGY. A variable has to be
on the list to survive both steps.

This is not a security boundary. AGY runs as you and can still read files in
your home folder, including saved logins.

And the boundary the whole design rests on: the extension speaks ACP to a
local program and nothing else. It makes no network calls, calls no Google
model API, and reads, copies or stores no AGY credential. Your sign-in stays
inside `agy`, where `agy login` put it. That is what keeps the extension a
client of the CLI rather than a proxy for the model behind it — which is the
distinction [Google's Antigravity terms](https://antigravity.google/terms/)
draw. Those terms are Google's to change and this document isn't legal
advice; your use of AGY stays subject to them.

A prompt is text plus any images you pasted, sent as ACP text and image
blocks (PNG, JPEG, GIF or WebP). AGY supports them — it says so in its ACP
handshake — so there's nothing to work around.

## Limits that follow from the design

- **No Pi system context.** Pi's system prompt and tools stay in Pi, for
  the reasons above. History reaches AGY only as its own session memory
  or as the plain-text restore described above — Pi compaction summaries
  and other models' messages can be included in that restore, and so may
  be sent to Google.
- **macOS and Linux only.** The launcher refuses Windows, requires an
  executable literally named `agy` at an absolute path
  (`~/.local/bin/agy`, or `PI_AGY_BIN`), and does no PATH search or fallback.

## Code map

| File | Job |
|---|---|
| [extensions/agy.ts](../extensions/agy.ts) | Pi provider, `/agy-models`, `/agy-mode`, permission dialog, streaming into Pi, session stamps and the context notice. |
| [src/native.ts](../src/native.ts) | One ACP session: handshake, session open/reopen with turn counting, mode/model confirmation, prompts, permission replies. |
| [src/context.ts](../src/context.ts) | Pure helpers: Pi messages to exchanges, catch-up selection within the character limit, notice wording. |
| [src/wire.ts](../src/wire.ts) | JSON-RPC transport to the watchdog; timeouts and limits. |
| [src/watchdog.ts](../src/watchdog.ts) | Owns the `agy` process group; cleans it up when Pi dies. |
| [src/launch.ts](../src/launch.ts) | Validates the `agy` binary and builds the environment AGY gets. |
| [src/permission.ts](../src/permission.ts) | Picks allow/reject option IDs by kind; trims oversized permission prompts. |

# AGY ACP extension for Pi

Use Google's Antigravity agent from inside Pi. This is a beta release.

Pick an `agy/` model in Pi's `/model` list and chat normally. Google's
[Antigravity CLI](https://antigravity.google/docs/cli), `agy`, does the work
with its own agent, tools and sign-in, and Pi shows the conversation.

![AGY answering in Pi](https://raw.githubusercontent.com/buildstacks-dev/pi-agy/main/docs/screenshot.png)

## Install

You need Pi 1.11 or later, Node 22.19 or later, macOS or Linux, and AGY.
Sign in first with `agy login`.

```bash
pi install npm:@buildstacks-dev/pi-agy@beta
```

Quit Pi and start it again. AGY is expected at `~/.local/bin/agy`; set
`PI_AGY_BIN` to an absolute path if yours is elsewhere.

## Use

- **`/model`**: choose `agy/cli` for AGY's own default model.
- **`/agy-models`**: ask AGY which models it offers and add them to `/model`. It sends no prompt.
- **`/agy-mode`**: `auto` (the start value), `default` or `plan`, for this Pi session. `plan` asks AGY to plan. It does not lock your files.

When AGY asks for permission, Pi shows the action with **Reject once** first
and **Allow once** second. Escape dismisses it. Unclear requests, and requests
with nobody to answer, are cancelled.

## How it works

AGY's licence only allows using it through the AGY CLI, so this extension
doesn't try to be a Google model client. It starts the `agy` program you
installed, unmodified, as `agy acp`, and talks to it over its standard input
and output using the [Agent Client Protocol](https://agentclientprotocol.com)
(ACP) — the interface AGY offers to other apps. The extension speaks ACP to a
local program and makes no network calls of its own: it calls no Google
model API, and your AGY sign-in stays inside `agy`. When a session
ends, AGY and the programs it started are stopped, even if Pi is killed.

[How it works in detail](docs/architecture.md) covers the turn flow, session
behaviour and cleanup.

Google's [Antigravity terms](https://antigravity.google/terms/), read on
27 December 2026, permit wrapping the unmodified program with another
interface through ACP. They prohibit using its credentials in other software,
using it as a raw model proxy, and sharing an account between people. Terms
change, and this is not legal advice. Your use of AGY remains subject to
them, including how Google may use your conversations.

### What AGY gets from your environment

If a tool like `uv` works in your terminal, AGY needs the same search path
to find it. On some networks it also needs a proxy or a custom certificate.
Pi passes these settings to AGY when it starts:

- **`PATH`**, so it can find your tools. Empty and relative entries are
  dropped, and the usual system and Homebrew folders are added at the end if
  missing. AGY can add its own tools to the front of the list.
- **Proxy settings**, if set: `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and
  `NO_PROXY`, in upper or lower case. A proxy address can contain a password,
  and AGY and the programs it runs will see it.
- **Certificate settings**, if set: `SSL_CERT_FILE`, `SSL_CERT_DIR`,
  `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO` and
  `NODE_EXTRA_CA_CERTS`.
- **The basics**: `HOME`, `LANG` (always `en_US.UTF-8`), `SSH_CONNECTION`, and
  on Linux, outside SSH, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`.

AGY still controls network access. For example, on macOS with AGY 1.6.4,
a command could reach a local proxy after approval in `/agy-mode default`,
but couldn't reach it in Auto mode.

Pi leaves out other variables, including API keys, tokens and `SSH_AUTH_SOCK`.
Without that last one, `git push` over SSH may fail if your key needs an SSH
agent.

This keeps keys from being handed to AGY by accident. It is not a security
boundary: AGY runs as you and can still read files in your home folder,
including saved logins.

### What AGY controls, not Pi

AGY keeps its own agent loop and tools, so Pi's settings don't reach it:
Pi's system prompt, Pi's tools, and Pi's permission or auto-mode settings
have no effect on what AGY does. Which tools AGY has, what Auto, Default and
Plan mean, and when AGY asks for permission are all dictated by the AGY CLI
and your AGY settings. Pi can only ask you when AGY itself asks.

> [!WARNING]
> **AGY starts in Auto mode and can change files outside your project without
> asking.** AGY runs its own tools as you, so nothing
> in Pi sees or stops them — Pi can only relay a question when AGY chooses
> to ask one. Use it in folders you trust, or run Pi in a container.
> `/agy-mode default` uses AGY's own permission settings instead of Auto,
> but some edits may still not ask.

## Good To Know

- **Images go over ACP, not as files.** Paste an image into Pi as usual and
  it's sent to AGY as an ACP image block (PNG, JPEG, GIF or WebP), because
  AGY advertises image support over ACP. Other image types are refused
  before AGY starts. Whether a given AGY model describes the image well is
  up to that model.
- **AGY keeps up with the chat as best it can.** Pi's system prompt and
  tools are never sent. Each AGY reply carries a small stamp (the AGY
  session ID and turn count, never sent to a model), so after a restart,
  a model or mode change, Escape, moving in the session tree or a fork,
  the extension reopens the same AGY session when it can. If AGY has
  fallen behind — say you used another model for a while — the messages
  it missed go with your next one. If it can't reopen, or has seen more
  than this point in the chat, a new session gets your first message and
  as many recent exchanges as fit in about 16,000 characters, with no
  summaries. A notice on screen says what AGY was actually given, and
  stays there while that session is in use; with `pi -p` it's the first
  line of the reply. If restoring fails, your message still goes to AGY.
  **If you used another model in the same chat, those messages may be
  sent to Google when AGY catches up.**
- AGY reads instruction files such as `AGENTS.md` in the folder by itself.
- The cost shows as zero because AGY does not report it. Your AGY plan's limits still apply.
- Pi shows a 1M-token context window for these models, but that number (and the 64K output limit beside it) is a Pi-side placeholder: neither `agy models` nor AGY's ACP session offers a context size to read, so AGY enforces its own real limits and Pi's context meter won't reflect them.

## Tested

- macOS (Apple silicon) with Pi 1.12 and signed-in AGY 1.6.4, including
  context restore after a restart, Escape, tree navigation, a fork and a
  model switch.
- Linux and Pi 1.11: the automated tests, which use a stand-in for AGY. A signed-in AGY has not been tested on Linux in this version.

## Develop

`npm install`, then `npm test`. This needs Pi installed, but no AGY and no account. `npm run test:live` uses your signed-in AGY and **uses up quota**.

MIT licensed. See the [changelog](CHANGELOG.md).

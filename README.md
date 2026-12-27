# AGY for Pi

> **Beta, and unofficial.** Not made or endorsed by Google.

> [!WARNING]
> **AGY starts in Auto mode and can change files outside your project without asking.** In our tests, AGY 1.6.4 edited a file outside the working folder and sent no permission request. AGY runs its own tools as you, so Pi's tool settings and Pi permission or auto-mode extensions **do not see or stop them**. Pi can only ask you when AGY itself asks. Use it in folders you trust, or run Pi in a container. `/agy-mode default` uses AGY's own permission settings instead of Auto, but some edits may still not ask.

Pick an `agy/` model in Pi's `/model` list and chat normally. Google's [Antigravity CLI](https://antigravity.google/docs/cli), `agy`, does the work with its own agent, tools and sign-in. Pi shows the conversation.

![AGY answering in Pi](https://raw.githubusercontent.com/buildstacks-dev/pi-agy/main/docs/screenshot.png)

## How it uses AGY

The extension starts the `agy` program you installed, unmodified, as `agy acp`, and talks to it over standard input and output using the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), the interface AGY offers to other apps.

- It never reads, copies or passes on your AGY sign-in, and never calls Google's model API itself.
- It does not feed AGY's model into Pi's agent. AGY keeps its own agent loop and tools.
- AGY gets a short list of environment variables, not Pi's. API keys in your environment are not passed on.
- When a session ends, AGY and the programs it started are stopped, even if Pi is killed.

Google's [Antigravity terms](https://antigravity.google/terms/), read on 27 December 2026, permit wrapping the unmodified program with another interface through ACP. They prohibit using its credentials in other software, using it as a raw model proxy, and sharing an account between people. Terms change, and this is not legal advice. Your use of AGY remains subject to them, including how Google may use your conversations.

## Install

You need Pi 1.11 or later, Node 22.19 or later, macOS or Linux, and AGY. Sign in with `agy login` first.

```bash
pi install git:github.com/buildstacks-dev/pi-agy
```

Quit Pi and start it again. AGY is expected at `~/.local/bin/agy`; set `PI_AGY_BIN` to an absolute path if yours is elsewhere.

## Use

- **`/model`**: choose `agy/cli` for AGY's own default model.
- **`/agy-models`**: ask AGY which models it offers and add them to `/model`. It sends no prompt.
- **`/agy-mode`**: `auto` (the start value), `default` or `plan`, for this Pi session. `plan` asks AGY to plan. It does not lock your files.

When AGY asks for permission, Pi shows the action with **Reject once** first and **Allow once** second. Escape dismisses it. Unclear requests, and requests with nobody to answer, are cancelled.

## Limits

- Text only, no images.
- AGY gets your latest message, not Pi's system prompt, tools or earlier conversation. It remembers the running session. Changing the model or mode, moving in the session tree, cancelling, an error or a restart begins a new one that remembers nothing.
- AGY reads instruction files such as `AGENTS.md` in the folder by itself.
- The cost shows as zero because AGY does not report it. Your AGY plan's limits still apply.

## With Pi Projects

[Pi Projects](https://github.com/buildstacks-dev/pi-projects) can run a thread on AGY: ask for a model such as `agy/cli`. Nothing needs setting up.

| AGY gets | AGY does not get |
|---|---|
| The coordinator's brief and the messages it passes on, word for word | The project's own instructions, saved memory and pinned-file list |
| `AGENTS.md` and similar files, which it reads from the folder | The worktree notes: which branch it is on, and how the work will be merged |
| The thread's folder as its working folder | Projects' tools for checklists, questions and background jobs |

Pi workers get the right-hand column through Pi's system prompt and tools, which this extension does not send. If something there matters, say it in the task or put it in `AGENTS.md`. The thread shows a short title for each AGY tool call as it happens. If AGY reports a failure, the line is marked `(failed)`. Pi records these lines as thinking blocks, so they can appear in chat and saved logs, but only AGY's reply text is posted as the thread's report.

## Tested

- macOS (Apple silicon) with Pi 1.12 and signed-in AGY 1.6.4.
- Linux and Pi 1.11: the automated tests, which use a stand-in for AGY. A signed-in AGY has not been tested on Linux in this version.

## Develop

`npm install`, then `npm test`. This needs Pi installed, but no AGY and no account. `npm run test:live` uses your signed-in AGY and **uses up quota**.

MIT licensed. See the [changelog](CHANGELOG.md).

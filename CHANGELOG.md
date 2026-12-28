# Changelog

## Unreleased

## [0.2.0-beta.2] - 2026-12-28

- Send pasted images to AGY as ACP image blocks, not just text.
- Keep AGY in step with the Pi chat: replies stamp the AGY session ID and
  turn count into the Pi session, so AGY sessions reopen after a restart,
  Escape, a tree move, a fork or a model/mode change. Missed messages are
  restored as plain text (about 16,000 characters, no summaries), a notice
  says what AGY was given, and a restore failure never blocks a message.
- Pass your `PATH` to AGY, so it can find tools in folders such as `~/.local/bin`. Empty and relative entries are dropped.
- Pass proxy and certificate settings to AGY if they are set. API keys, tokens and `SSH_AUTH_SOCK` are still not passed.

## [0.2.0-beta.1] - 2026-12-27

First public beta.

- Use the installed AGY CLI from Pi's `/model` list, over the Agent Client Protocol.
- `/agy-models` lists AGY's models. `/agy-mode` picks Auto, Default or Plan.
- The extension shows as `agy.js` in Pi's extension list instead of `extensions`.

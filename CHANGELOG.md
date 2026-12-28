# Changelog

## Unreleased

- Send pasted images to AGY as ACP image blocks, not just text.
- Pass your `PATH` to AGY, so it can find tools in folders such as `~/.local/bin`. Empty and relative entries are dropped.
- Pass proxy and certificate settings to AGY if they are set. API keys, tokens and `SSH_AUTH_SOCK` are still not passed.

## [0.2.0-beta.1] - 2026-12-27

First public beta.

- Use the installed AGY CLI from Pi's `/model` list, over the Agent Client Protocol.
- `/agy-models` lists AGY's models. `/agy-mode` picks Auto, Default or Plan.
- The extension shows as `agy.js` in Pi's extension list instead of `extensions`.

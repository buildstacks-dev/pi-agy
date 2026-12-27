# Changelog

## Unreleased

- Show AGY tool activity and failures live in Pi Projects threads, separate from the final report.

## [0.2.0-beta.1] - 2026-12-27

First public beta.

- Use the installed AGY CLI from Pi's `/model` list, over the Agent Client Protocol.
- `/agy-models` lists AGY's models. `/agy-mode` picks Auto, Default or Plan.
- Works in Pi Projects threads like any other model. The older separate Projects worker, its setup and its permission hook are removed.
- The extension shows as `agy.js` in Pi's extension list instead of `extensions`.

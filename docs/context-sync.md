# Context sync between Pi and AGY

**Status: proposal, not built.**

## The problem

Pi works with AGY through the Agent Client Protocol (ACP). AGY keeps its own copy of the conversation, separate from the Pi session. The extension sends AGY only your latest message, because AGY remembers the rest.

This breaks when the Pi session changes in a way AGY doesn't follow. Today, each of these closes the AGY session, and your next message starts a new, empty one:

- restarting Pi, or opening another chat
- forking or cloning a chat
- moving to an earlier point in the session tree
- changing the model or the AGY mode
- pressing Escape to stop AGY
- an error

The old messages are still on your screen, but AGY can't see them.

## The solution

We make a best effort to give AGY the context it lost. Whenever AGY is still missing part of the chat, you see a notice. It stays on screen for as long as that AGY session is in use, without getting in your way.

The notice says what AGY was given. For example:

- *AGY started a new session. It has your first message and the last 6 exchanges. 9 exchanges in between were left out.*
- *AGY started a new session with only your latest message. It can't see anything above.*

Where there is no screen, such as `pi -p` or a Projects thread, the notice is the first line of AGY's reply.

If restoring the context fails for any reason, your message still goes to AGY, and the notice says what is missing.

### Reopen the AGY session when possible

Every AGY session has an ID, and AGY can reopen an earlier session from that ID with its memory intact.

So we save a small stamp with each AGY reply in Pi: the AGY session ID and the number of turns so far. This includes replies you stopped with Escape. The stamp is never sent to a model and uses no tokens.

When you continue a chat, we ask AGY to reopen the session in the stamp, then compare its turns with the Pi chat:

| What we find | Example | What we do |
|---|---|---|
| **In step** | You restarted Pi, or pressed Escape | Continue in the same AGY session |
| **AGY is behind** | You used another model, then came back | Continue in the same AGY session, and send the messages it missed |
| **AGY is ahead** | You went back to an earlier point in the chat | Start a new AGY session, because AGY can't forget what came later |
| **Can't reopen** | AGY no longer has the session, or there is no stamp | Start a new AGY session |

### Catch up a new AGY session

A new session is sent your first message, which usually describes the task, and as many recent exchanges as fit in about 16,000 characters (roughly 4,000 tokens). They go in the same prompt as your latest message.

This covers what you and the models wrote, with one line for each tool call. It leaves out tool results, thinking and older images.

We also tell AGY to check the files first. Going back in the Pi chat doesn't undo changes to files, so they may be newer than the conversation.

The same limit applies when AGY is behind. If the missed messages don't all fit, we stay in the same AGY session and send the most recent ones. The notice says how many were left out.

## What we don't do

We don't write summaries. That would need another model, which adds cost and delay, and a summary can be wrong. If something important was left out, tell AGY again or put it in `AGENTS.md`.

## Good to know

- If you used another model in the same chat, those messages may be sent to Google when AGY catches up.
- If you open copies of the same chat in two Pi windows, both could use the same AGY session. We may not notice until one of them is reopened.

## What we have checked

We tested AGY 1.6.4 directly on macOS, without Pi. A new AGY process reopened an earlier session using the same session ID, and AGY remembered the conversation, including a turn that had been cancelled. We could also count the turns.

We still need to test changing the model or mode in a reopened session, turns with images, and what happens after AGY shortens its own history. If any of these doesn't work reliably, we start a new session instead.

## Build plan

We build all of this together. The tests cover every row in the table and check that the notice matches what AGY was really sent.

## Reference

The idea of using the session ID and turn count comes from [pi-antigravity-acp](https://github.com/just-joshn/pi-antigravity-cli-acp).

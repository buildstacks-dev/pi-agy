import { homedir } from 'node:os';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { permissionDetails } from '../src/permission.js';
import { behindNotice, buildCatchup, catchupPrompt, exchangesFrom, newSessionNotice } from '../src/context.js';
import { NativeSession } from '../src/native.js';
const binary = () => process.env.PI_AGY_BIN ?? join(homedir(), '.local/bin/agy');
const clean = (s) => s.replace(/[\p{Cc}\p{Cf}]/gu, c => c === '\n' ? c : ' ');
const modes = { auto: 'Auto', default: 'Default', plan: 'Plan' };
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
// Cache only model IDs explicitly requested with /agy-models. Never run AGY
// on Pi startup; validate the chosen ID again against the live ACP session.
const catalogPath = () => join(getAgentDir(), 'agy-models.json');
function cachedModels() {
    try {
        const cache = JSON.parse(readFileSync(catalogPath(), 'utf8'));
        if (cache.binary === binary() && Array.isArray(cache.ids) && cache.ids.every((id) => typeof id === 'string'))
            return [...new Set(cache.ids)];
    }
    catch { /* absent or stale */ }
    return [];
}
function review(ctx) {
    return async (call, signal) => {
        if (!ctx.hasUI || signal.aborted)
            return;
        const details = permissionDetails(call);
        if (!details) {
            ctx.ui.notify('AGY request too large to review; dismissed', 'warning');
            return;
        }
        const title = clean(String(call.name ?? call.kind ?? 'Tool'));
        const hidden = details.hidden ? ` (${details.hidden} characters omitted)` : '';
        // Keep actual inputs (including cwd and flags), not just the agent's title.
        const shown = JSON.parse(details.text);
        if (shown.input && shown.name && shown.title === shown.input.CommandLine)
            delete shown.title;
        delete shown.sessionUpdate;
        delete shown.toolCallId;
        delete shown.status;
        let body = JSON.stringify(shown, null, 2);
        if (ctx.mode === 'tui' && shown.name === 'run_command' && typeof shown.input?.CommandLine === 'string') {
            const { CommandLine, ...parameters } = shown.input;
            const { input, name, kind, ...extra } = shown;
            // Keep every extra field visible without burying the command in ACP metadata.
            body = [`$ ${JSON.stringify(CommandLine).slice(1, -1)}`,
                ...Object.entries(parameters).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`),
                ...(Object.keys(extra).length ? [JSON.stringify(extra)] : [])].join('\n');
        }
        const answer = await ctx.ui.select(`AGY · ${title}${hidden}\n${clean(body)}`, ['Reject once', 'Allow once'], { signal, blockedKind: 'permission' });
        if (answer === 'Allow once')
            return 'allow_once';
        if (answer === 'Reject once') {
            ctx.ui.notify(`AGY · ${title} rejected`, 'info');
            return 'reject_once';
        }
    };
}
export default function agyExtension(pi) {
    let mode = 'auto';
    let client;
    // A stamped session still being reopened; it becomes the client if it is in step.
    let opening;
    let selected;
    let turn;
    let busy = false;
    // What the live AGY session covers: Pi turns given to it and its own turn
    // count. The stamp in the Pi session carries the same facts across restarts.
    let live;
    let liveNotice;
    // The stamp is a custom session entry: never sent to a model, no tokens.
    function readStamp(ctx) {
        try {
            const entries = ctx.sessionManager.getBranch();
            for (let i = entries.length - 1; i >= 0; i--) {
                const entry = entries[i];
                // Compaction rewrites the message list, so a count of covered turns
                // taken before it no longer points at the right place.
                if (entry.type === 'compaction')
                    return undefined;
                if (entry.type !== 'custom' || entry.customType !== 'agy-context')
                    continue;
                const data = entry.data;
                if (typeof data?.sessionId === 'string' && data.sessionId &&
                    Number.isSafeInteger(data.turns) && data.turns >= 0 &&
                    Number.isSafeInteger(data.covered) && data.covered >= 0) {
                    // A later stamp for this AGY session on another branch means AGY
                    // is ahead of this point, whatever the replay count says.
                    const latest = ctx.sessionManager.getEntries().findLast(e => e.type === 'custom' && e.customType === 'agy-context' && e.data?.sessionId === data.sessionId);
                    return latest?.id === entry.id ? data : undefined;
                }
                return undefined;
            }
        }
        catch { /* no usable stamp */ }
        return undefined;
    }
    function isCompacted(ctx) {
        return ctx.sessionManager.getBranch().some(entry => entry.type === 'compaction');
    }
    function appendStamp(stamp) {
        try {
            pi.appendEntry('agy-context', stamp);
        }
        catch { /* the turn still counts in memory */ }
    }
    function showNotice(ctx) {
        if (ctx.mode === 'tui')
            ctx.ui.setWidget('agy-context', liveNotice?.split('\n'));
    }
    async function reset() {
        const owner = client;
        const candidate = opening;
        opening = undefined;
        await candidate?.close();
        await owner?.close();
        if (client === owner)
            client = undefined;
        live = undefined;
        liveNotice = undefined;
    }
    function status(ctx, active = ctx.model?.provider === 'agy') {
        ctx.ui.setStatus('agy', active ? `AGY · ${modes[mode]}` : undefined);
        if (!active && ctx.mode === 'tui')
            ctx.ui.setWidget('agy-context', undefined);
    }
    pi.on('session_start', (_, ctx) => status(ctx));
    pi.on('model_select', async ({ model }, ctx) => {
        await reset();
        status(ctx, model.provider === 'agy');
    });
    pi.on('session_shutdown', reset);
    pi.on('session_tree', reset);
    pi.on('session_compact', reset);
    // Only consume a foreground agent turn. Never execute background summaries,
    // titles, compaction jobs or other extensions' model requests as CLI tasks.
    pi.on('turn_start', (_, ctx) => { turn = ctx.model?.provider === 'agy' ? ctx : undefined; });
    pi.on('turn_end', () => { turn = undefined; });
    const streamSimple = (model, context, options = {}) => {
        const stream = createAssistantMessageEventStream();
        const message = {
            role: 'assistant', provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(),
            content: [], stopReason: 'pending', usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
        };
        const ctx = turn;
        turn = undefined;
        const { signal } = options;
        const abort = () => (opening ?? client)?.cancel();
        let events = Promise.resolve();
        let ended = false;
        let text;
        const endText = () => {
            if (!text)
                return;
            stream.push({ type: 'text_end', contentIndex: message.content.length - 1, content: text.text, partial: message });
            text = undefined;
        };
        const openText = () => {
            if (!text) {
                text = { type: 'text', text: '' };
                message.content.push(text);
                stream.push({ type: 'text_start', contentIndex: message.content.length - 1, partial: message });
            }
            return text;
        };
        // Projects appends deltas by contentIndex. Give each call its own line so
        // even a late failure can mark the original call without repeating it.
        const calls = new Map();
        const open = new Set();
        const endCall = (contentIndex, failed = false) => {
            const block = message.content[contentIndex];
            if (block.type !== 'thinking' || !open.delete(contentIndex))
                return;
            if (failed) {
                const delta = ' (failed)';
                block.thinking += delta;
                stream.push({ type: 'thinking_delta', contentIndex, delta, partial: message });
            }
            stream.push({ type: 'thinking_end', contentIndex, content: block.thinking, partial: message });
        };
        const endBlocks = () => {
            ended = true;
            endText();
            for (const index of open)
                endCall(index);
        };
        const update = (data) => {
            events = events.then(async () => {
                await options.onProviderStreamEvent?.(data, model);
                if (ended || signal?.aborted)
                    return;
                if (data.sessionUpdate === 'tool_call' || data.sessionUpdate === 'tool_call_update') {
                    const id = data.toolCallId;
                    let contentIndex = calls.get(id);
                    if (contentIndex === undefined) {
                        const label = data.title === data.rawInput?.CommandLine ? undefined : data.title;
                        const title = clean(String(label ?? data.name ?? data.kind ?? 'tool')).replace(/[\n\u2028\u2029]/g, ' ').slice(0, 100);
                        const delta = `AGY · ${title.trim() || 'tool'}`;
                        ctx?.ui.setWorkingMessage(delta);
                        endText();
                        const block = { type: 'thinking', thinking: '' };
                        contentIndex = message.content.push(block) - 1;
                        calls.set(id, contentIndex);
                        open.add(contentIndex);
                        stream.push({ type: 'thinking_start', contentIndex, partial: message });
                        block.thinking = delta;
                        stream.push({ type: 'thinking_delta', contentIndex, delta, partial: message });
                    }
                    if (data.status === 'completed' || data.status === 'failed')
                        endCall(contentIndex, data.status === 'failed');
                    return;
                }
                if (data.sessionUpdate !== 'agent_message_chunk' || data.content?.type !== 'text')
                    return;
                const delta = clean(data.content.text);
                if (!text) {
                    text = { type: 'text', text: '' };
                    message.content.push(text);
                    stream.push({ type: 'text_start', contentIndex: message.content.length - 1, partial: message });
                }
                text.text += delta;
                stream.push({ type: 'text_delta', contentIndex: message.content.length - 1, delta, partial: message });
            });
            void events.catch(abort);
        };
        void (async () => {
            let owns = false;
            let pendingStamp;
            let stamped = false;
            try {
                if (!ctx || ctx.model?.id !== model.id || busy)
                    throw Error('AGY requires a foreground Pi chat turn');
                if (!ctx.isProjectTrusted())
                    throw Error('AGY requires a trusted Pi workspace');
                const last = context.messages.at(-1);
                if (last?.role !== 'user')
                    throw Error('AGY expects a new user message');
                // AGY advertises ACP promptCapabilities.image, so images go over the
                // wire as ACP image blocks rather than being saved to a file first.
                const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
                const images = [];
                const text = typeof last.content === 'string' ? last.content : last.content.map(part => {
                    if (part.type === 'text')
                        return part.text;
                    if (part.type !== 'image' || !imageTypes.has(part.mimeType) || typeof part.data !== 'string' || !part.data)
                        throw Error('AGY accepts text and PNG, JPEG, GIF or WebP images');
                    images.push({ type: 'image', data: part.data, mimeType: part.mimeType });
                    return '';
                }).filter(Boolean).join('\n');
                if (!text.trim() && !images.length)
                    throw Error('Expected a text or image prompt');
                signal?.throwIfAborted();
                busy = owns = true;
                signal?.addEventListener('abort', abort, { once: true });
                // Work out what AGY is missing before anything is sent. Any failure
                // here falls back to a new session with only the latest message; the
                // user's message still goes to AGY either way.
                let promptText = text;
                let freshNotice;
                const hadPrior = context.messages.slice(0, -1).some(m => m.role === 'user' || m.role === 'assistant');
                let exchanges = [];
                let exchangesOk = true;
                try {
                    exchanges = exchangesFrom(context.messages.slice(0, -1));
                }
                catch {
                    exchangesOk = false;
                }
                const piBefore = exchanges.length;
                if (client && (client.stopped || selected !== model.id || client.cwd !== ctx.cwd ||
                    !live || live.covered !== piBefore))
                    await reset();
                if (!client) {
                    const stamp = exchangesOk ? readStamp(ctx) : undefined;
                    if (stamp) {
                        const candidate = opening = new NativeSession(binary(), ctx.cwd);
                        try {
                            const loaded = await candidate.load(stamp.sessionId, mode, model.id === 'cli' ? undefined : model.id);
                            // A short count means AGY shortened or lost its history; a
                            // long one means it is ahead of this point in the Pi chat.
                            if (loaded.turns !== stamp.turns || stamp.covered > piBefore)
                                throw Error('AGY session out of step');
                            if (opening !== candidate)
                                throw Error('AGY session closed');
                            client = candidate;
                            selected = model.id;
                            live = { covered: stamp.covered, turns: loaded.turns };
                            liveNotice = stamp.notice;
                            ctx.ui.setStatus('agy', `AGY · ${modes[mode]} · ${clean(loaded.model)}`);
                            if (stamp.covered < piBefore) {
                                const missed = buildCatchup(exchanges.slice(stamp.covered), false);
                                if (missed.included)
                                    promptText = catchupPrompt(missed, text, false);
                                freshNotice = behindNotice(missed);
                                // What this session missed earlier is still missing.
                                liveNotice = [stamp.notice, freshNotice].filter(Boolean).join('\n') || undefined;
                            }
                        }
                        catch {
                            // Can't reopen: start a new session below, but only once this
                            // one is confirmed gone. Otherwise keep it as the client, so
                            // no turn can start a second AGY beside it.
                            client = candidate;
                            await candidate.close();
                            client = undefined;
                            signal?.throwIfAborted();
                            if (opening !== candidate)
                                throw Error('AGY session closed');
                        }
                        finally {
                            if (opening === candidate)
                                opening = undefined;
                        }
                    }
                    if (!client) {
                        ctx.ui.setWorkingMessage('Starting AGY…');
                        client = new NativeSession(binary(), ctx.cwd);
                        selected = model.id;
                        const info = await client.open(mode, model.id === 'cli' ? undefined : model.id);
                        ctx.ui.setStatus('agy', `AGY · ${modes[mode]} · ${clean(info.model)}`);
                        live = { covered: piBefore, turns: 0 };
                        if (!exchangesOk) {
                            liveNotice = freshNotice = hadPrior
                                ? "AGY started a new session with only your latest message. It can't see anything above." : undefined;
                        }
                        else
                            try {
                                const restored = buildCatchup(exchanges, true);
                                const notice = newSessionNotice(restored, isCompacted(ctx));
                                if (restored.included)
                                    promptText = catchupPrompt(restored, text, true);
                                liveNotice = freshNotice = notice;
                            }
                            catch {
                                liveNotice = freshNotice = hadPrior
                                    ? "AGY started a new session with only your latest message. It can't see anything above." : undefined;
                            }
                    }
                }
                signal?.throwIfAborted();
                // Let Pi inspect and replace all outgoing text, including restored history.
                const payload = { text: promptText };
                const request = await options.onPayload?.(payload, model) ?? payload;
                if (typeof request !== 'object' || !('text' in request) || typeof request.text !== 'string' ||
                    (!request.text.trim() && !images.length))
                    throw Error('Expected a text or image prompt');
                signal?.throwIfAborted();
                ctx.ui.setWorkingMessage('AGY…');
                stream.push({ type: 'start', partial: message });
                showNotice(ctx);
                // Where there is no screen, the notice is the first line of the reply.
                if (freshNotice && ctx.mode !== 'tui') {
                    const block = openText();
                    const delta = `${freshNotice}\n`;
                    block.text += delta;
                    stream.push({ type: 'text_delta', contentIndex: message.content.length - 1, delta, partial: message });
                }
                const blocks = [...(request.text.trim() ? [{ type: 'text', text: request.text }] : []), ...images];
                if (client.sessionId && live)
                    pendingStamp = { sessionId: client.sessionId, turns: live.turns + 1, covered: piBefore + 1, notice: liveNotice };
                const result = await client.prompt(blocks, update, review(ctx));
                await events;
                // AGY has this turn now, even if it ended badly. Stamp it before
                // anything else can fail, so a later reopen counts correctly.
                if (pendingStamp) {
                    live = { covered: pendingStamp.covered, turns: pendingStamp.turns };
                    appendStamp(pendingStamp);
                    stamped = true;
                }
                signal?.throwIfAborted();
                if (result.stopReason !== 'end_turn' && result.stopReason !== 'max_tokens')
                    throw Error(`AGY stopped: ${clean(String(result.stopReason))}`);
                const u = result.usage;
                if (u) {
                    const n = (v) => Number.isSafeInteger(v) && v >= 0 ? v : 0;
                    Object.assign(message.usage, { input: n(u.inputTokens), output: n(u.outputTokens), cacheRead: n(u.cachedReadTokens),
                        cacheWrite: n(u.cachedWriteTokens), totalTokens: n(u.totalTokens) });
                }
                endBlocks();
                message.stopReason = result.stopReason === 'max_tokens' ? 'length' : 'stop';
                stream.push({ type: 'done', reason: message.stopReason, message });
            }
            catch (error) {
                // Escape keeps the AGY session: AGY retained the turn, so stamp it
                // and leave the session usable for the next message.
                if (owns && signal?.aborted && pendingStamp && !stamped) {
                    live = { covered: pendingStamp.covered, turns: pendingStamp.turns };
                    appendStamp(pendingStamp);
                    stamped = true;
                }
                if (owns && !signal?.aborted)
                    try {
                        await reset();
                    }
                    catch (cleanup) {
                        error = cleanup;
                    }
                endBlocks();
                message.stopReason = signal?.aborted ? 'aborted' : 'error';
                message.errorMessage = signal?.aborted ? 'AGY cancelled' : error instanceof Error ? error.message : 'AGY failed';
                stream.push({ type: 'error', reason: message.stopReason, error: message });
            }
            finally {
                signal?.removeEventListener('abort', abort);
                if (owns) {
                    busy = false;
                    ctx?.ui.setWorkingMessage();
                }
                stream.end();
            }
        })();
        return stream;
    };
    function register(ids = []) {
        pi.registerProvider('agy', {
            name: 'Antigravity CLI', api: 'agy-acp', baseUrl: 'acp://local', apiKey: 'local-cli', streamSimple,
            models: ['cli', ...ids.filter(id => id !== 'cli' && /^[\w.-]+$/.test(id))].map(id => ({
                id, name: id === 'cli' ? 'AGY · CLI default' : `AGY · ${id}`, input: ['text', 'image'], reasoning: false,
                contextWindow: 1048576, maxTokens: 65536, cost,
            })),
        });
    }
    register(cachedModels());
    pi.registerCommand('agy-models', { description: 'Discover this CLI’s models for /model', async handler(_, ctx) {
            if (!ctx.isProjectTrusted() || busy)
                throw Error('AGY needs an idle, trusted workspace');
            const discovery = new NativeSession(binary(), ctx.cwd);
            try {
                const { models } = await discovery.open(mode);
                const target = catalogPath();
                const temp = `${target}.${randomUUID()}`;
                writeFileSync(temp, JSON.stringify({ binary: binary(), ids: models }), { mode: 0o600, flag: 'wx' });
                renameSync(temp, target);
                register(models);
                ctx.ui.notify(`AGY · ${models.length} models available in /model`, 'info');
            }
            finally {
                await discovery.close();
            }
        } });
    pi.registerCommand('agy-mode', { description: 'AGY mode: auto, default or plan (keeps the conversation)', async handler(args, ctx) {
            if (busy)
                throw Error('Stop the current AGY turn first');
            const next = args.trim() || await ctx.ui.select('AGY mode · keeps the conversation', Object.keys(modes));
            if (!next)
                return;
            if (!Object.hasOwn(modes, next))
                throw Error('Choose auto, default or plan');
            if (next !== mode) {
                await reset();
                mode = next;
            }
            status(ctx);
            ctx.ui.notify(`AGY · ${modes[mode]}`, 'info');
        } });
}

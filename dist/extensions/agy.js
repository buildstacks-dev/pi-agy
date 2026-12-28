import { homedir } from 'node:os';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { permissionDetails } from '../src/permission.js';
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
    let selected;
    let turn;
    let busy = false;
    async function reset() {
        const owner = client;
        await owner?.close();
        if (client === owner)
            client = undefined;
    }
    function status(ctx, active = ctx.model?.provider === 'agy') {
        ctx.ui.setStatus('agy', active ? `AGY · ${modes[mode]}` : undefined);
    }
    pi.on('session_start', (_, ctx) => status(ctx));
    pi.on('model_select', async ({ model }, ctx) => {
        await reset();
        status(ctx, model.provider === 'agy');
    });
    pi.on('session_shutdown', reset);
    pi.on('session_tree', reset);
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
        const abort = () => client?.cancel();
        let events = Promise.resolve();
        let ended = false;
        let text;
        const endText = () => {
            if (!text)
                return;
            stream.push({ type: 'text_end', contentIndex: message.content.length - 1, content: text.text, partial: message });
            text = undefined;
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
                const payload = { text };
                const request = await options.onPayload?.(payload, model) ?? payload;
                if (typeof request !== 'object' || !('text' in request) || typeof request.text !== 'string' ||
                    (!request.text.trim() && !images.length))
                    throw Error('Expected a text or image prompt');
                signal?.throwIfAborted();
                busy = owns = true;
                signal?.addEventListener('abort', abort, { once: true });
                if (client && (client.stopped || selected !== model.id || client.cwd !== ctx.cwd))
                    await reset();
                if (!client) {
                    ctx.ui.setWorkingMessage('Starting AGY…');
                    client = new NativeSession(binary(), ctx.cwd);
                    selected = model.id;
                    const info = await client.open(mode, model.id === 'cli' ? undefined : model.id);
                    ctx.ui.setStatus('agy', `AGY · ${modes[mode]} · ${clean(info.model)}`);
                }
                signal?.throwIfAborted();
                ctx.ui.setWorkingMessage('AGY…');
                stream.push({ type: 'start', partial: message });
                const blocks = [...(request.text.trim() ? [{ type: 'text', text: request.text }] : []), ...images];
                const result = await client.prompt(blocks, update, review(ctx));
                await events;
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
                if (owns)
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
    pi.registerCommand('agy-mode', { description: 'AGY mode: auto, default or plan (starts fresh)', async handler(args, ctx) {
            if (busy)
                throw Error('Stop the current AGY turn first');
            const next = args.trim() || await ctx.ui.select('AGY mode · starts a fresh conversation', Object.keys(modes));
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

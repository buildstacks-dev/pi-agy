import { validate } from './launch.js';
import { permissionOptions } from './permission.js';
import { Wire } from './wire.js';
function choices(option) {
    if (option.type !== 'select' || !Array.isArray(option.options))
        throw Error('Invalid ACP select option');
    const values = option.options.flatMap((item) => item.options ?? [item]).map((item) => item.value);
    if (!values.every((value) => typeof value === 'string' && value.length) || !values.includes(option.currentValue)) {
        throw Error('Invalid ACP select values');
    }
    return values;
}
function option(list, category) {
    const found = list.filter(o => o.category === category || o.id === category);
    const [item] = found;
    if (found.length !== 1 || typeof item.id !== 'string' || !item.id || list.filter(o => o.id === item.id).length !== 1)
        throw Error(`Missing or ambiguous AGY ${category} option`);
    const ids = choices(item);
    if (new Set(ids).size !== ids.length)
        throw Error(`Ambiguous AGY ${category} values`);
    return { id: item.id, value: item.currentValue, ids };
}
/** One CLI process, one ACP session. AGY owns the tools and its permission policy. */
export class NativeSession {
    cwd;
    wire;
    id;
    mode;
    model;
    closing;
    turn;
    questions = new Set();
    queue = Promise.resolve();
    cancelTimer;
    counting = false;
    replayTurns = 0;
    replayLast;
    constructor(binary, cwd) {
        this.cwd = cwd;
        this.wire = new Wire(validate({ binary, cwd }), packet => this.receive(packet), () => this.fail());
    }
    get stopped() { return !!this.closing; }
    get sessionId() { return this.id; }
    fail() { void this.close().catch(() => { }); }
    close() {
        this.turn?.abort.abort();
        clearTimeout(this.cancelTimer);
        return this.closing ??= this.wire.close();
    }
    cancel() {
        if (!this.turn || !this.wire.awaitingReply)
            return this.fail();
        if (this.turn.abort.signal.aborted)
            return;
        this.turn.abort.abort();
        this.wire.send({ method: 'session/cancel', params: { sessionId: this.id } });
        this.cancelTimer = setTimeout(() => this.fail(), 1000);
    }
    async open(mode, model) {
        const init = await this.wire.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
        if (init.protocolVersion !== 1)
            throw Error('ACP v1 required');
        const session = await this.wire.call('session/new', { cwd: this.cwd, mcpServers: [] });
        const sessionId = session.sessionId;
        if (!sessionId || typeof sessionId !== 'string')
            throw Error('Missing AGY session ID');
        this.id = sessionId;
        return this.configure(session.configOptions, mode, model);
    }
    /** Reopen an earlier session and count its turns from the replay. AGY
     * replays each user message, tool call and piece of reply text as one
     * update. A turn can be text, tool, text, so a tool call never starts one.
     * An image-only turn loses its user chunk: its reply then directly follows
     * the previous reply. If it began with a tool call it can't be told apart
     * and is missed, which makes the count short and starts a new session.
     * Replay arrives while no prompt is active, so it never reaches Pi. */
    async load(sessionId, mode, model) {
        const init = await this.wire.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
        if (init.protocolVersion !== 1)
            throw Error('ACP v1 required');
        this.id = sessionId;
        this.counting = true;
        this.replayTurns = 0;
        this.replayLast = undefined;
        let session;
        try {
            session = await this.wire.call('session/load', { sessionId, cwd: this.cwd, mcpServers: [] });
        }
        finally {
            this.counting = false;
        }
        if (!Array.isArray(session.configOptions))
            throw Error('Missing AGY session options');
        const configured = await this.configure(session.configOptions, mode, model);
        return { ...configured, turns: this.replayTurns };
    }
    countReplay(update) {
        const kind = update.sessionUpdate;
        if (kind === 'user_message_chunk') {
            this.replayTurns++;
            this.replayLast = 'user';
        }
        else if (kind === 'agent_message_chunk') {
            if (!this.replayLast || this.replayLast === 'agent')
                this.replayTurns++;
            this.replayLast = 'agent';
        }
        else if (kind === 'agent_thought_chunk' || kind === 'tool_call' || kind === 'tool_call_update') {
            if (!this.replayLast)
                this.replayTurns++;
            this.replayLast = 'activity';
        }
    }
    async configure(list, mode, model) {
        const sessionId = this.id;
        if (!sessionId)
            throw Error('Missing AGY session ID');
        const set = async (id, value) => {
            const result = await this.wire.call('session/set_config_option', { sessionId, configId: id, value });
            list = result.configOptions;
        };
        const original = option(list, 'model');
        if (model && !original.ids.includes(model))
            throw Error('Model unavailable. Run /agy-models to refresh.');
        const policy = option(list, 'mode');
        if (!policy.ids.includes(mode))
            throw Error(`AGY does not offer ${mode} mode`);
        this.mode = mode;
        if (policy.value !== mode)
            await set(policy.id, mode);
        this.check(list);
        // AGY echoes config changes *after* the RPC result. Pin the policy first;
        // its echo can still contain the old model while set(model) is pending.
        if (model && original.value !== model)
            await set(original.id, model);
        this.model = model ?? original.value;
        this.check(list);
        return { models: original.ids, model: this.model };
    }
    check(list) {
        if (option(list, 'mode').value !== this.mode || (this.model && option(list, 'model').value !== this.model))
            throw Error('AGY did not confirm the selected mode and model');
    }
    receive({ method, params, id }) {
        const same = !!this.id && params?.sessionId === this.id;
        const turn = this.turn;
        if (id === undefined) {
            if (!same || method !== 'session/update')
                return;
            const u = params.update;
            if (this.counting)
                this.countReplay(u);
            if (this.mode && u.sessionUpdate === 'current_mode_update' && u.currentModeId !== this.mode)
                throw Error('AGY mode changed');
            if (this.mode && u.sessionUpdate === 'config_option_update')
                this.check(u.configOptions);
            if (turn && !turn.abort.signal.aborted && this.wire.awaitingReply)
                turn.update(u);
            return;
        }
        if (typeof id !== 'string' && !Number.isSafeInteger(id))
            throw Error('Invalid ACP request ID');
        if (this.questions.has(id))
            throw Error('Duplicate permission request');
        if (method !== 'session/request_permission') {
            this.wire.send({ id, error: { code: -32601, message: 'Method not supported' } });
            return;
        }
        const options = permissionOptions(params?.options);
        const call = params?.toolCall;
        const reply = (optionId) => this.wire.send({ id, result: { outcome: optionId ?
                    { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
        if (!same || !turn || !options || !this.wire.awaitingReply || typeof call?.toolCallId !== 'string' || !call.toolCallId ||
            !(call.title || call.name || call.rawInput || call.args))
            return reply();
        // Serialize concurrent dialogs; never let a late response cross a turn boundary.
        this.questions.add(id);
        const active = () => this.turn === turn && !turn.abort.signal.aborted && this.wire.awaitingReply;
        this.queue = this.queue.then(async () => {
            let choice;
            try {
                if (active())
                    choice = await turn.review(call, turn.abort.signal);
            }
            catch { /* dismiss */ }
            this.questions.delete(id);
            reply(active() && (choice === 'allow_once' || choice === 'reject_once') ? options[choice] : undefined);
        }).catch(() => this.fail());
    }
    async prompt(blocks, update, review) {
        const hasText = blocks.some(b => b.type === 'text' && typeof b.text === 'string' && b.text.trim());
        const hasImage = blocks.some(b => b.type === 'image' && typeof b.data === 'string' && b.data.length);
        if (this.turn || !this.mode || (!hasText && !hasImage))
            throw Error('Expected a ready AGY session and a prompt');
        const abort = new AbortController();
        this.turn = { update, review, abort };
        try {
            const result = await this.wire.call('session/prompt', { sessionId: this.id, prompt: blocks });
            if (this.questions.size)
                throw Error('AGY ended a turn with unresolved permissions');
            return result;
        }
        finally {
            clearTimeout(this.cancelTimer);
            abort.abort();
            this.turn = undefined;
        }
    }
}

// Pure helpers for restoring Pi conversation context into an AGY session.
// No summaries: exchanges are copied as written, one line per tool call,
// without tool results, thinking or image data.

export interface Exchange { user: string; lines: string[] }

type Msg = Record<string, any>;

function textOf(content: unknown): { text: string; image: boolean } {
  if (typeof content === 'string') return { text: content, image: false };
  if (!Array.isArray(content)) return { text: '', image: false };
  let image = false;
  const parts: string[] = [];
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') parts.push(part.text);
    else if (part?.type === 'image') image = true;
  }
  return { text: parts.join('\n'), image };
}

/** Group Pi messages into exchanges: one user message plus what followed it
 * until the next user message. Compaction/branch summaries start an exchange
 * so their text can still be restored after Pi shortens its own context. */
export function exchangesFrom(messages: readonly Msg[]): Exchange[] {
  const exchanges: Exchange[] = [];
  let current: Exchange | undefined;
  for (const message of messages) {
    if (message?.role === 'user' || message?.role === 'compactionSummary' || message?.role === 'branchSummary') {
      const { text, image } = textOf(message.content);
      current = { user: text || (image ? '[image]' : ''), lines: [] };
      exchanges.push(current);
      continue;
    }
    if (message?.role !== 'assistant' || !current || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text) current.lines.push(part.text);
      else if (part?.type === 'toolCall' && typeof part.name === 'string' && part.name) current.lines.push(`[tool call: ${part.name}]`);
      // AGY tool activity is stored in Pi as thinking lines starting "AGY · ".
      else if (part?.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.startsWith('AGY · '))
        current.lines.push(`[tool call: ${part.thinking.slice(5).trim()}]`);
    }
  }
  return exchanges;
}

export function renderExchange(exchange: Exchange): string {
  return [`User: ${exchange.user}`, ...exchange.lines.map(line => `Assistant: ${line}`)].join('\n');
}

export interface Catchup {
  text: string;
  included: number;
  includedFirst: boolean;
  recent: number;
  omitted: number;
  total: number;
}

export const CATCHUP_LIMIT = 16000;

/** Pick the first exchange (new sessions only) plus as many recent exchanges
 * as fit in the limit. Nothing is rewritten or summarised. */
export function buildCatchup(exchanges: readonly Exchange[], includeFirst: boolean, limit = CATCHUP_LIMIT): Catchup {
  const rendered = exchanges.map(renderExchange);
  const chosen = new Set<number>();
  let used = 0;
  let includedFirst = false;
  if (includeFirst && rendered.length && rendered[0].length <= limit) {
    chosen.add(0);
    used += rendered[0].length;
    includedFirst = true;
  }
  let recent = 0;
  for (let i = rendered.length - 1; i >= (includedFirst ? 1 : 0); i--) {
    if (used + rendered[i].length > limit) continue;
    chosen.add(i);
    used += rendered[i].length;
    recent++;
  }
  const picked = [...chosen].sort((a, b) => a - b);
  return {
    text: picked.map(i => rendered[i]).join('\n\n'),
    included: chosen.size,
    includedFirst,
    recent,
    omitted: exchanges.length - chosen.size,
    total: exchanges.length,
  };
}

export function catchupPrompt(catchup: Catchup, latest: string, restored: boolean): string {
  const intro = restored
    ? 'The conversation below happened before this AGY session started and is restored for context. Check the current files before relying on it: files on disk may be newer than this conversation.'
    : 'The messages below happened while this AGY session was not in use and are restored for context. Check the current files before relying on them: files on disk may be newer than this conversation.';
  return `${intro}\n\n${catchup.text}\n\n[Latest message]\n${latest}`;
}

/** Notice wording is derived only from what was actually included. */
export function newSessionNotice(catchup: Catchup | undefined): string | undefined {
  if (!catchup || catchup.total === 0) return undefined;
  if (catchup.included === 0) return "AGY started a new session with only your latest message. It can't see anything above.";
  if (catchup.omitted === 0) return undefined;
  if (catchup.includedFirst && catchup.recent > 0)
    return `AGY started a new session. It has your first message and the last ${catchup.recent} exchanges. ${catchup.omitted} exchanges in between were left out.`;
  if (catchup.includedFirst)
    return `AGY started a new session. It has your first message. ${catchup.omitted} exchanges were left out.`;
  return `AGY started a new session. It has the last ${catchup.recent} exchanges. ${catchup.omitted} earlier exchanges were left out.`;
}

export function behindNotice(catchup: Catchup): string | undefined {
  if (catchup.omitted === 0) return undefined;
  return `AGY was missing ${catchup.total} exchanges. It now has the last ${catchup.recent} of them; ${catchup.omitted} were left out.`;
}

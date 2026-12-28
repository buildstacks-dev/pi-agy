// Pure helpers for restoring Pi conversation context into an AGY session.
// No summaries: exchanges are copied as written (only a newest one that is too
// long loses its middle), one line per tool call, without tool results,
// thinking or image data.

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
  /** The most recent exchange was too long and lost its middle. */
  cut: boolean;
}

export const CATCHUP_LIMIT = 16000;

/** Keep the start (what was asked) and the end (where it finished). */
function cutMiddle(text: string, limit: number): string {
  const marker = `\n[… middle of this exchange left out: ${text.length} characters in full …]\n`;
  const half = Math.max(0, Math.floor((limit - marker.length) / 2));
  // Don't leave half of a surrogate pair on either side of the cut.
  const head = text.slice(0, half).replace(/[\uD800-\uDBFF]$/, '');
  const tail = text.slice(text.length - half).replace(/^[\uDC00-\uDFFF]/, '');
  return head + marker + tail;
}

/** Pick the most recent exchange, the first one (new sessions only) and then
 * an unbroken run of recent exchanges back from the newest, while they fit.
 * Nothing is summarised; only a newest exchange that is too long is cut. */
export function buildCatchup(exchanges: readonly Exchange[], includeFirst: boolean, limit = CATCHUP_LIMIT): Catchup {
  const rendered = exchanges.map(renderExchange);
  const last = rendered.length - 1;
  const chosen = new Set<number>();
  let used = 0;
  let recent = 0;
  let cut = false;
  let includedFirst = false;
  if (last >= 0) {
    // Leave room for the first exchange unless it would take over half.
    const first = includeFirst && last > 0 ? rendered[0].length : 0;
    const room = first <= limit / 2 ? limit - first : limit;
    if (rendered[last].length > room) {
      rendered[last] = cutMiddle(rendered[last], room);
      cut = true;
    }
    chosen.add(last);
    used = rendered[last].length;
    recent = 1;
    if (first && used + first <= limit) {
      chosen.add(0);
      used += first;
      includedFirst = true;
    }
    for (let i = last - 1; i >= (includedFirst ? 1 : 0); i--) {
      // Stop at the first gap, so "the last N exchanges" is always true.
      if (used + rendered[i].length > limit) break;
      chosen.add(i);
      used += rendered[i].length;
      recent++;
    }
  }
  const picked = [...chosen].sort((a, b) => a - b);
  return {
    text: picked.map(i => rendered[i]).join('\n\n'),
    included: chosen.size,
    includedFirst,
    recent,
    omitted: exchanges.length - chosen.size,
    total: exchanges.length,
    cut,
  };
}

export function catchupPrompt(catchup: Catchup, latest: string, restored: boolean): string {
  const intro = restored
    ? 'The conversation below happened before this AGY session started and is restored for context. Check the current files before relying on it: files on disk may be newer than this conversation.'
    : 'The messages below happened while this AGY session was not in use and are restored for context. Check the current files before relying on them: files on disk may be newer than this conversation.';
  return `${intro}\n\n${catchup.text}\n\n[Latest message]\n${latest}`;
}

const count = (n: number) => `${n} ${n === 1 ? 'exchange' : 'exchanges'}`;
const were = (n: number) => n === 1 ? 'was' : 'were';
const lastOf = (n: number) => n === 1 ? 'the last exchange' : `the last ${n} exchanges`;
const shortened = ' The most recent one was too long, so its middle was left out.';

/** Notice wording is derived only from what was actually included. After Pi
 * compacts a chat, its first exchange is Pi's summary, not the first message. */
export function newSessionNotice(catchup: Catchup | undefined, compacted = false): string | undefined {
  if (!catchup || catchup.total === 0) return undefined;
  const { included, includedFirst, recent, omitted, cut } = catchup;
  if (included === 0) return "AGY started a new session with only your latest message. It can't see anything above.";
  const tail = cut ? shortened : '';
  if (omitted === 0) {
    if (compacted) return `AGY started a new session. Pi compacted this chat, so AGY has Pi's summary in place of the older messages.${tail}`;
    return cut ? `AGY started a new session. It has every earlier exchange.${tail}` : undefined;
  }
  if (includedFirst)
    return `AGY started a new session. It has ${compacted ? "Pi's summary of the older messages" : 'your first message'} and ${lastOf(recent)}. ${count(omitted)} in between ${were(omitted)} left out.${tail}`;
  return `AGY started a new session. It has ${lastOf(recent)}. ${omitted} earlier ${omitted === 1 ? 'exchange was' : 'exchanges were'} left out.${tail}`;
}

export function behindNotice(catchup: Catchup): string | undefined {
  const { recent, omitted, total, cut } = catchup;
  if (omitted === 0 && !cut) return undefined;
  const has = omitted === 0 ? 'It now has them.' : `It now has the last ${recent} of them; ${omitted} ${were(omitted)} left out.`;
  return `AGY was missing ${count(total)}. ${has}${cut ? shortened : ''}`;
}

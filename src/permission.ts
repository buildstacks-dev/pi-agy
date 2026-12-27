import type { Packet } from './wire.js';

/** The IDs for allowing and refusing once, by ACP kind and never by label. Undefined when they are not clear. */
export function permissionOptions(options: Packet[]) {
  if (!Array.isArray(options) || !options.every(o => o && typeof o.optionId === 'string' && o.optionId.length) ||
      new Set(options.map(o => o.optionId)).size !== options.length) return;
  const allow = options.filter(o => o.kind === 'allow_once');
  const reject = options.filter(o => o.kind === 'reject_once');
  if (allow.length !== 1 || reject.length !== 1) return;
  return { allow_once: allow[0].optionId as string, reject_once: reject[0].optionId as string };
}

const long = new Set(['Content', 'Target', 'Replacement', 'newText', 'oldText']);
const isEdit = ({ name, kind }: Packet) => ['write_file', 'edit_file'].includes(name) || ['edit', 'delete', 'move'].includes(kind);

/** The action for a permission question. AGY repeats itself on the wire, so the
 * copies are left out. Only the text of a file change may be shortened, and
 * `hidden` says by how much. Undefined when it is too long to ask about. */
export function permissionDetails(toolCall: Packet): { text: string; hidden: number } | undefined {
  const { args, rawInput, content, ...rest } = toolCall;
  const input = rawInput ?? args;
  const shown: Packet = { ...rest, ...(input === undefined ? {} : { input }) };
  if (args !== undefined && JSON.stringify(args) !== JSON.stringify(input)) shown.args = args;
  if (content !== undefined && !(Array.isArray(content) && content.every(c => c?.type === 'diff' && c.path === input?.Path && c.newText === input?.Content && c.oldText == null))) shown.content = content;
  let hidden = 0;
  const text = (shorten: boolean) => JSON.stringify(shown, (key, value) => {
    if (!shorten || !long.has(key) || typeof value !== 'string' || value.length <= 1000) return value;
    hidden += value.length - 1000;
    return `${value.slice(0, 1000)}… (${value.length - 1000} more characters)`;
  });
  const full = text(false);
  if (full.length <= 4096) return { text: full, hidden };
  const short = isEdit(toolCall) ? text(true) : full;
  return short.length <= 4096 ? { text: short, hidden } : undefined;
}

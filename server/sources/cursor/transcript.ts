import { closeSync, readSync } from 'node:fs';
// Keep the transcript's free text and tool payloads out of the Office.
import type { ActivityDescription } from '../../../shared/activity';
import { SPECIAL } from '../../../shared/activity';
import { tr } from '../../../shared/i18n';
import { openCursorFile, validCwd } from './files';

export interface CursorEvent {
  state: 'working' | 'success' | 'error';
  activity: ActivityDescription;
  at?: number;
  cwd?: string;
}

interface CursorRecord {
  events: CursorEvent[];
  cloud?: true;
}

const tools = new Map<string, () => ActivityDescription>([
  ['read', () => ({ kind: 'read', icon: '📖', text: tr('Lendo arquivo') })],
  ['write', () => ({ kind: 'write', icon: '📝', text: tr('Escrevendo arquivo') })],
  ['edit', () => ({ kind: 'edit', icon: '✏️', text: tr('Editando arquivo') })],
  ['grep', () => ({ kind: 'search', icon: '🔎', text: tr('Buscando no projeto') })],
  ['glob', () => ({ kind: 'search', icon: '🔎', text: tr('Buscando no projeto') })],
  ['shell', () => ({ kind: 'run', icon: '▶️', text: tr('Executando um comando') })],
  ['task', () => ({ kind: 'delegate', icon: '🤝', text: tr('Delegando uma tarefa') })],
]);

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function cloudRecord(r: Record<string, unknown>): boolean {
  return r.cloud === true || r.isCloud === true || r.isCloudAgent === true || !!r.cloudAgentId ||
    [r.origin, r.source, r.type].some((v) => typeof v === 'string' && /^(?:cloud|remote|background)(?:[-_ ]?agent)?(?:[-_ ]|$)/i.test(v));
}

export function parseCursorLine(line: string): CursorRecord | undefined {
  let r: Record<string, unknown> | undefined;
  try {
    r = object(JSON.parse(line));
  } catch {
    return;
  }
  if (!r) return;
  if (cloudRecord(r)) return { cloud: true, events: [] };

  const at = typeof r.timestamp === 'number' ? r.timestamp :
    typeof r.timestamp === 'string' && /^\d{4}-\d\d-\d\dT/.test(r.timestamp) ? Date.parse(r.timestamp) : NaN;
  const cwd = validCwd(r.cwd);
  const event = (state: CursorEvent['state'], activity: ActivityDescription): CursorEvent => ({
    state, activity, ...(Number.isFinite(at) && at > 0 ? { at } : {}), ...(cwd ? { cwd } : {}),
  });
  const tool = (name: unknown): CursorEvent => event('working',
    (typeof name === 'string' ? tools.get(name.toLowerCase())?.() : undefined) ??
    { kind: 'other', icon: '🔧', text: tr('Usando uma ferramenta') });
  if (r.type === 'turn_ended') {
    if (r.status === 'success') return { events: [event('success', SPECIAL.turnDone())] };
    if (r.status === 'error') return { events: [event('error', { kind: 'error', icon: '⚠️', text: tr('Turno terminou com erro') })] };
    return;
  }
  if (r.type === 'tool_use') return { events: [tool(r.name)] };
  const content = object(r.message)?.content;
  if (!Array.isArray(content)) return;
  if (r.role === 'user' && content.some((item) => object(item)?.type === 'text')) {
    return { events: [event('working', { kind: 'prompt', icon: '💬', text: tr('Trabalhando em um pedido') })] };
  }
  if (r.role === 'assistant') {
    const events = content.slice(0, 128).flatMap((item) => {
      const block = object(item);
      if (block?.type === 'tool_use') return [tool(block.name)];
      if (block?.type === 'text') return [event('working', { kind: 'respond', icon: '✍️', text: tr('Respondendo') })];
      return [];
    });
    if (events.length) return { events };
  }
}

/** Check the initial records as well when a bounded tail starts later in the stream. */
export function hasCloudMarker(path: string): boolean {
  const fd = openCursorFile(path);
  try {
    const bytes = Buffer.alloc(64 * 1024);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    const last = bytes.subarray(0, size).lastIndexOf(10);
    return last >= 0 && bytes.toString('utf8', 0, last).split('\n').some((line) => parseCursorLine(line)?.cloud);
  } finally {
    closeSync(fd);
  }
}

import { describe, expect, it } from 'vitest';
import {
  MAESTRO_DRAWER_WIDTH_DEFAULT,
  MAESTRO_DRAWER_WIDTH_MAX,
  MAESTRO_DRAWER_WIDTH_MIN,
  applyChatStreamEvent,
  clampDrawerWidth,
  correlateExecutorSessions,
  extractExecutorSessions,
  isPlanApprovable,
  loadDrawerWidth,
  normalizeAgents,
  normalizeHistory,
  normalizeMessage,
  normalizeSessions,
  saveDrawerWidth,
  type MaestroHistory,
  type MaestroMessage,
} from './maestro-model';

const history = (messages: MaestroMessage[] = [], sessionId = 's1'): MaestroHistory => ({
  sessionId,
  busy: false,
  messages,
  executions: [],
});

const message = (rowId: number, overrides: Partial<MaestroMessage> = {}): MaestroMessage => ({
  rowId,
  messageId: `m${rowId}`,
  role: 'agent',
  content: `message ${rowId}`,
  createdAt: rowId,
  state: 'sent',
  attachments: [],
  timelineEvent: false,
  ...overrides,
});

describe('normalizeAgents/normalizeSessions', () => {
  it('keeps only rows with an id and falls back to the id for names', () => {
    const agents = normalizeAgents([
      { id: 'dev-maestro', displayName: 'dev-maestro' },
      { id: 'x', projectId: 'chubby-blocks' },
      { name: 'sem id' },
      null,
    ]);
    expect(agents).toEqual([
      { id: 'dev-maestro', projectId: 'dev-maestro', displayName: 'dev-maestro', avatar: undefined, executor: undefined },
      { id: 'x', projectId: 'chubby-blocks', displayName: 'x', avatar: undefined, executor: undefined },
    ]);
  });

  it('accepts a list or { items } and requires sessionId + agentId', () => {
    expect(normalizeSessions([{ sessionId: 's1', agentId: 'a' }, { sessionId: 's2' }])).toHaveLength(1);
    expect(normalizeSessions({ items: [{ sessionId: 's3', agentId: 'a', title: 'Oi' }] })[0]?.title).toBe('Oi');
  });
});

describe('normalizeHistory', () => {
  it('sorts by rowId and keeps the last copy of a repeated messageId', () => {
    const normalized = normalizeHistory({
      sessionId: 's1',
      busy: true,
      messages: [
        { rowId: 2, messageId: 'b', role: 'user', content: 'second' },
        { rowId: 1, messageId: 'a', role: 'agent', content: 'first' },
        { rowId: 2, messageId: 'b', role: 'user', content: 'second v2' },
      ],
    });
    expect(normalized.busy).toBe(true);
    expect(normalized.messages.map((m) => m.content)).toEqual(['first', 'second v2']);
  });

  it('reads executions from an object map or a list', () => {
    const fromMap = normalizeHistory({ executions: { t1: { taskId: 't1', progress: 40 } } });
    expect(fromMap.executions[0]).toMatchObject({ taskId: 't1', progress: 40 });
    const fromList = normalizeHistory({ executions: [{ taskId: 't2', panelStatus: 'running' }, {}] });
    expect(fromList.executions.map((e) => e.taskId)).toEqual(['t2']);
  });
});

describe('applyChatStreamEvent', () => {
  it('merges a delta for the open agent and session only', () => {
    const base = history([message(1, { role: 'user' })]);
    const next = applyChatStreamEvent(base, 'a', {
      event: 'chat.delta',
      data: { agentId: 'a', sessionId: 's1', message: { rowId: 2, messageId: 'm2', content: 'olá', role: 'agent' } },
    });
    expect(next.messages.map((m) => m.content)).toEqual(['message 1', 'olá']);
    expect(applyChatStreamEvent(base, 'b', { event: 'chat.delta', data: { agentId: 'a', sessionId: 's1', message: {} } })).toBe(base);
    expect(applyChatStreamEvent(base, 'a', { event: 'chat.delta', data: { agentId: 'a', sessionId: 'other' } })).toBe(base);
  });

  it('tracks busy and ignores unrelated events', () => {
    const busy = applyChatStreamEvent(history(), 'a', { event: 'chat.busy', data: { agentId: 'a', sessionId: 's1', busy: true } });
    expect(busy.busy).toBe(true);
    const base = history();
    expect(applyChatStreamEvent(base, 'a', { event: 'heartbeat', data: {} })).toBe(base);
    expect(applyChatStreamEvent(base, 'a', { event: 'chat.busy', data: null })).toBe(base);
  });
});

describe('plans', () => {
  it('offers approval only for a plan without execution yet', () => {
    expect(isPlanApprovable({ summary: '', steps: [], version: 1 })).toBe(true);
    expect(isPlanApprovable({ summary: '', steps: [], version: 1, approvalStatus: 'approved' })).toBe(false);
    expect(isPlanApprovable({ summary: '', steps: [], version: 1, executionTaskId: 't1' })).toBe(false);
    expect(isPlanApprovable(undefined)).toBe(false);
  });
});

describe('correlateExecutorSessions', () => {
  const ref = (taskId: string, executorSessionId: string, executor?: string) => ({ taskId, executorSessionId, executor });

  it('links only by the exact provider session', () => {
    const links = correlateExecutorSessions([ref('t1', 'sess-1', 'codex')], [{ id: 'agent-a', provider: 'codex', sessionId: 'sess-1' }]);
    expect(links.get('t1')).toBe('agent-a');
    expect(correlateExecutorSessions([ref('t1', 'sess-1')], [{ id: 'a', sessionId: 'sess-2' }]).size).toBe(0);
  });

  it('prefers the matching provider and skips ambiguous candidates', () => {
    const agents = [
      { id: 'cursor-a', provider: 'cursor', sessionId: 'shared' },
      { id: 'codex-a', provider: 'codex', sessionId: 'shared' },
    ];
    expect(correlateExecutorSessions([ref('t1', 'shared', 'codex')], agents).get('t1')).toBe('codex-a');
    expect(correlateExecutorSessions([ref('t1', 'shared')], agents).size).toBe(0);
  });

  it('extracts the executor session from orchestrator.executor events only', () => {
    const refs = extractExecutorSessions([
      message(1, { taskId: 't1', taskEventName: 'orchestrator.executor', taskData: { executorSessionId: 'sess-1', executor: 'codex' } }),
      message(2, { taskId: 't2', taskEventName: 'orchestrator.executor', taskData: {} }),
      message(3, { taskId: 't3', taskEventName: 'other', taskData: { executorSessionId: 'sess-3' } }),
      message(4, { taskEventName: 'orchestrator.executor', taskData: { executorSessionId: 'sess-4' } }),
    ]);
    expect(refs).toEqual([{ taskId: 't1', executorSessionId: 'sess-1', executor: 'codex' }]);
  });
});

describe('drawer width', () => {
  it('clamps and persists', () => {
    expect(clampDrawerWidth(Number.NaN)).toBe(MAESTRO_DRAWER_WIDTH_DEFAULT);
    expect(clampDrawerWidth(10)).toBe(MAESTRO_DRAWER_WIDTH_MIN);
    expect(clampDrawerWidth(9999)).toBe(MAESTRO_DRAWER_WIDTH_MAX);
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(loadDrawerWidth(storage)).toBe(MAESTRO_DRAWER_WIDTH_DEFAULT);
    expect(saveDrawerWidth(500, storage)).toBe(500);
    expect(loadDrawerWidth(storage)).toBe(500);
    expect(loadDrawerWidth(null)).toBe(MAESTRO_DRAWER_WIDTH_DEFAULT);
  });
});

describe('normalizeMessage', () => {
  it('requires an id and content', () => {
    expect(normalizeMessage({ messageId: 'm', content: '' })).toMatchObject({ messageId: 'm', rowId: 0 });
    expect(normalizeMessage({ content: 'sem id' })).toBeUndefined();
    expect(normalizeMessage({ messageId: 'm' })).toBeUndefined();
  });
});

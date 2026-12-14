import { describe, expect, it } from 'vitest';
import {
  MAESTRO_DRAWER_WIDTH_DEFAULT,
  MAESTRO_DRAWER_WIDTH_MAX,
  MAESTRO_DRAWER_WIDTH_MIN,
  applyChatStreamEvent,
  clampDrawerWidth,
  correlateExecutorSessions,
  extractExecutorSessions,
  isActiveExecution,
  isPlanApprovable,
  loadDrawerWidth,
  normalizeAgents,
  mergeMessage,
  normalizeHistory,
  normalizeMessage,
  normalizeSessions,
  saveDrawerWidth,
  applyFirstMessageTitle,
  hidesContentForPlan,
  isDefaultSessionTitle,
  isPendingEchoed,
  lastChatRowId,
  sortChronologically,
  mergeSessionTitles,
  normalizePlan,
  pendingInsertIndex,
  planPathForFetch,
  provisionalSessionTitle,
  SESSION_TITLE_MAX,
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
  it('sorts by rowId when there is no createdAt and keeps the last copy of a repeated messageId', () => {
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


describe('isActiveExecution', () => {
  it('keeps only running panel statuses in the active list', () => {
    expect(isActiveExecution({ taskId: 't', panelStatus: 'Working' })).toBe(true);
    expect(isActiveExecution({ taskId: 't', panelStatus: ' queued ' })).toBe(true);
    expect(isActiveExecution({ taskId: 't', panelStatus: 'verifying' })).toBe(true);
    expect(isActiveExecution({ taskId: 't', panelStatus: 'waiting' })).toBe(true);
    expect(isActiveExecution({ taskId: 't', panelStatus: 'done' })).toBe(false);
    expect(isActiveExecution({ taskId: 't', status: 'working' })).toBe(false);
    expect(isActiveExecution({ taskId: 't' })).toBe(false);
  });
});

describe('normalizeMessage', () => {
  it('requires an id and content', () => {
    expect(normalizeMessage({ messageId: 'm', content: '' })).toMatchObject({ messageId: 'm', rowId: 0 });
    expect(normalizeMessage({ content: 'sem id' })).toBeUndefined();
    expect(normalizeMessage({ messageId: 'm' })).toBeUndefined();
  });
});


describe('plan card detection', () => {
  it('ignores empty or placeholder plan objects on ordinary messages', () => {
    expect(normalizeMessage({ messageId: 'q', content: 'Tarefa enfileirada', plan: {} })?.plan).toBeUndefined();
    expect(normalizeMessage({ messageId: 'v', content: 'Vou começar', plan: { summary: 'Vou começar', steps: [], version: 1 } })?.plan).toBeUndefined();
    expect(normalizeMessage({ messageId: 'n', content: 'Concluída', plan: null })?.plan).toBeUndefined();
    expect(normalizeMessage({ messageId: 'w', content: 'x', plan: { steps: ['  ', ''] } })?.plan).toBeUndefined();
  });

  it('keeps a real plan and de-duplicates its steps', () => {
    const plan = normalizePlan({
      summary: 'Plano curto',
      steps: ['1. Criar script', '1. Criar script', '2. Testar', ' 3. Documentar '],
      planFileUrl: 'workspaces/dev-maestro/plans/p.md',
      planId: 'pln_1',
    });
    expect(plan).toMatchObject({ summary: 'Plano curto', planId: 'pln_1', steps: ['1. Criar script', '2. Testar', '3. Documentar'] });
    expect(normalizePlan({ planPath: 'workspaces/dev-maestro/plans/p.md' })?.planFileUrl).toBe('workspaces/dev-maestro/plans/p.md');
    expect(normalizePlan({ planCardSteps: ['a', 'b'] })?.steps).toEqual(['a', 'b']);
  });

  it('hides the body when the card already shows the plan', () => {
    const withSteps = message(1, { content: 'Plano\n1. a\n2. b', plan: { summary: 'Plano', steps: ['1. a', '2. b'], version: 1 } });
    const fileOnly = message(2, { content: 'Plano salvo.', plan: { summary: '', steps: [], planFileUrl: 'p.md', version: 1 } });
    expect(hidesContentForPlan(withSteps)).toBe(true);
    expect(hidesContentForPlan(fileOnly)).toBe(false);
    expect(hidesContentForPlan(message(3))).toBe(false);
  });

  it('builds the plan-content path relative to the maestro root', () => {
    expect(planPathForFetch('/mnt/storage/projects/dev-maestro/workspaces/dev-maestro/plans/p.md')).toBe('workspaces/dev-maestro/plans/p.md');
    expect(planPathForFetch('C:\\dev\\workspaces\\x\\plans\\p.md')).toBe('workspaces/x/plans/p.md');
    expect(planPathForFetch('/plans/p.md')).toBe('plans/p.md');
  });
});

describe('session tab titles', () => {
  const session = (sessionId: string, title: string) => ({ sessionId, agentId: 'a', title, createdAt: '', updatedAt: '' });

  it('renames a placeholder tab from its first message right away', () => {
    const next = applyFirstMessageTitle([session('s1', 'Nova conversa'), session('s2', 'Outra')], 's1', 'Qual é a branch atual?');
    expect(next.map((s) => s.title)).toEqual(['Qual é a branch atual?', 'Outra']);
    expect(applyFirstMessageTitle([session('s1', '')], 's1', 'oi')[0]!.title).toBe('oi');
  });

  it('does not rename a tab that already has a title', () => {
    expect(applyFirstMessageTitle([session('s1', 'Leia o README')], 's1', 'segunda mensagem')[0]!.title).toBe('Leia o README');
  });

  it('cuts long first messages like the Hub', () => {
    const title = provisionalSessionTitle('x'.repeat(100));
    expect(title).toHaveLength(SESSION_TITLE_MAX);
    expect(title.endsWith('...')).toBe(true);
    expect(isDefaultSessionTitle(' nova Conversa ')).toBe(true);
  });

  it('keeps the provisional title while the Hub still reports the placeholder', () => {
    const merged = mergeSessionTitles([session('s1', 'Nova conversa'), session('s2', 'Hub title')], [session('s1', 'oi'), session('s2', 'old')]);
    expect(merged.map((s) => s.title)).toEqual(['oi', 'Hub title']);
  });
});

describe('chronological order with synthetic timeline rowIds', () => {
  const timeline = (rowId: number, createdAt: number, taskId: string, taskSequence: number, name: string): Record<string, unknown> => ({
    rowId,
    messageId: 't-' + taskId + '-' + taskSequence,
    role: 'system',
    content: name,
    createdAt,
    taskId,
    taskSequence,
    timelineEvent: true,
    taskEventName: name,
  });
  const chat = (rowId: number, createdAt: number, role: string, content: string): Record<string, unknown> => ({
    rowId,
    messageId: 'c' + rowId,
    role,
    content,
    createdAt,
  });

  const hubRows = [
    chat(294, 1000, 'user', 'first'),
    timeline(2000000000002, 1010, 'a', 2, 'task.status_changed'),
    timeline(2000000000004, 1020, 'a', 4, 'executor.message'),
    chat(296, 1030, 'agent', 'first done'),
    chat(300, 1100, 'user', 'plano: x'),
    timeline(2000000000002, 1110, 'b', 2, 'task.status_changed'),
    timeline(2000000918298, 1120, 'b', 900000, 'orchestrator.stage'),
    chat(302, 1130, 'agent', 'the plan'),
    chat(303, 2000, 'user', 'oi'),
    chat(304, 2001, 'agent', 'Oi! Em que posso ajudar no dev-maestro?'),
  ];

  it('keeps "oi" and its reply after every earlier timeline event, whatever the order or rowId', () => {
    const expected = hubRows.map((row) => row.content);
    for (const rows of [hubRows, [...hubRows].reverse(), [...hubRows].sort((a, b) => (a.rowId as number) - (b.rowId as number))]) {
      const out = normalizeHistory({ sessionId: 's1', messages: rows }).messages;
      expect(out.map((m) => m.content)).toEqual(expected);
      expect(out.slice(-2).map((m) => m.content)).toEqual(['oi', 'Oi! Em que posso ajudar no dev-maestro?']);
      expect(out.slice(-2).some((m) => m.timelineEvent)).toBe(false);
    }
  });

  it('merges a streamed reply after older timeline lines instead of by rowId', () => {
    const base = normalizeHistory({ sessionId: 's1', messages: hubRows.slice(0, 8) }).messages;
    const withOi = mergeMessage(base, normalizeMessage(chat(303, 2000, 'user', 'oi'))!);
    const withReply = mergeMessage(withOi, normalizeMessage(chat(304, 2001, 'agent', 'reply'))!);
    expect(withReply.slice(-2).map((m) => m.content)).toEqual(['oi', 'reply']);
    expect(withReply).toHaveLength(10);
  });

  it('falls back to rowId when createdAt is missing and uses taskSequence on equal times', () => {
    const rows = [
      { rowId: 2, messageId: 'b', role: 'user', content: 'b' },
      { rowId: 1, messageId: 'a', role: 'user', content: 'a' },
    ];
    expect(sortChronologically(normalizeHistory({ messages: rows }).messages).map((m) => m.content)).toEqual(['a', 'b']);
    const tied = normalizeHistory({
      messages: [timeline(9, 50, 'a', 9, 'task.cancelled'), timeline(8, 50, 'a', 8, 'task.status_changed')],
    }).messages;
    expect(tied.map((m) => m.content)).toEqual(['task.status_changed', 'task.cancelled']);
  });

  it('ignores timeline rowIds when computing the send point of an optimistic message', () => {
    const msgs = normalizeHistory({ messages: hubRows }).messages;
    expect(lastChatRowId(msgs)).toBe(304);
  });
});

describe('optimistic message placement', () => {
  it('renders the pending user message above timeline lines that arrived after it was sent', () => {
    const msgs = [
      message(1),
      message(2, { createdAt: 2 }),
      message(2000000000002, { timelineEvent: true, createdAt: 3 }),
      message(2000000000004, { timelineEvent: true, taskEventName: 'task.claimed', createdAt: 8 }),
    ];
    expect(pendingInsertIndex(msgs, 2, 5)).toBe(3);
    expect(pendingInsertIndex(msgs, 2, 2)).toBe(2);
    expect(pendingInsertIndex(msgs, 9, 99)).toBe(4);
  });

  it('keeps the pending message below old timeline lines that have synthetic high rowIds', () => {
    const msgs = [
      message(300, { role: 'user', createdAt: 10 }),
      message(2000000000002, { timelineEvent: true, createdAt: 11 }),
      message(2000000918298, { timelineEvent: true, taskEventName: 'orchestrator.stage', createdAt: 12 }),
    ];
    expect(lastChatRowId(msgs)).toBe(300);
    expect(pendingInsertIndex(msgs, lastChatRowId(msgs), 20)).toBe(3);
  });

  it('detects when the Hub persisted the optimistic message', () => {
    const msgs = [message(1, { role: 'user', content: 'oi' }), message(4, { role: 'user', content: ' oi ' })];
    expect(isPendingEchoed(msgs, 1, 'oi')).toBe(true);
    expect(isPendingEchoed(msgs, 4, 'oi')).toBe(false);
  });
});

describe('task-anchored timeline lines', () => {
  const row = (rowId: number, createdAt: number, role: string, content: string, taskId?: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    rowId,
    messageId: (extra.timelineEvent ? 't-' + taskId + '-' + String(extra.taskSequence) : 'c' + rowId),
    role,
    content,
    createdAt,
    ...(taskId ? { taskId } : {}),
    ...extra,
  });
  const ev = (rowId: number, createdAt: number, taskId: string, seq: number, name: string, content: string): Record<string, unknown> =>
    row(rowId, createdAt, 'system', content, taskId, { timelineEvent: true, taskSequence: seq, taskEventName: name });
  // Shape of session chs_8a8e6ce06e4e41bf9c756087475ffb22: the plan task is cancelled 1s after an unrelated "oi".
  const plan = 'tsk_plan';
  const rows = [
    row(311, 1797106327758, 'user', 'plano: x', plan),
    row(312, 1797106327883, 'system', 'Preparando plano', plan),
    ev(2000000000002, 1797106331115, plan, 2, 'task.status_changed', 'Task claimed'),
    ev(2000000000008, 1797106355969, plan, 8, 'task.status_changed', 'Aguardando sua ação'),
    row(313, 1797106356087, 'agent', 'the plan', plan),
    row(314, 1797106357338, 'user', 'oi'),
    row(315, 1797106357352, 'agent', 'Oi! Em que posso ajudar no dev-maestro?'),
    ev(2000000000009, 1797106358452, plan, 9, 'task.status_changed', 'Task cancelled'),
    ev(2000000936451, 1797106358452, plan, 900000, 'orchestrator.stage', 'Cancelada'),
  ];

  it('keeps a late cancellation of an earlier task with that task, never after a newer unrelated "oi"', () => {
    for (const input of [rows, [...rows].reverse()]) {
      const out = normalizeHistory({ sessionId: 's', messages: input }).messages.map((m) => m.content);
      expect(out).toEqual([
        'plano: x',
        'Preparando plano',
        'Task claimed',
        'Aguardando sua ação',
        'the plan',
        'Task cancelled',
        'Cancelada',
        'oi',
        'Oi! Em que posso ajudar no dev-maestro?',
      ]);
    }
  });

  it('keeps the anchoring when the late events arrive as live deltas', () => {
    let msgs = normalizeHistory({ sessionId: 's', messages: rows.slice(0, 7) }).messages;
    msgs = mergeMessage(msgs, normalizeMessage(rows[7])!);
    msgs = mergeMessage(msgs, normalizeMessage(rows[8])!);
    expect(msgs.slice(-2).map((m) => m.content)).toEqual(['oi', 'Oi! Em que posso ajudar no dev-maestro?']);
    expect(msgs.slice(-2).some((m) => m.timelineEvent)).toBe(false);
  });

  it('anchors a task without chat turns at its first event and keeps lines without taskId chronological', () => {
    const out = normalizeHistory({
      messages: [
        ev(2000000000002, 10, 'bg', 2, 'task.status_changed', 'bg claimed'),
        row(1, 20, 'user', 'hello'),
        ev(2000000000008, 30, 'bg', 8, 'task.status_changed', 'bg done'),
        row(2, 40, 'agent', 'loose', undefined, { timelineEvent: true }),
      ],
    }).messages.map((m) => m.content);
    expect(out).toEqual(['bg claimed', 'bg done', 'hello', 'loose']);
  });

  it('keeps the optimistic message at the bottom even with an old task line anchored above', () => {
    const msgs = normalizeHistory({ sessionId: 's', messages: rows }).messages;
    expect(pendingInsertIndex(msgs, lastChatRowId(msgs), 1797106400000)).toBe(msgs.length);
  });
});

// Model for dev-maestro chat in Habblaud: converts Hub responses (history, SSE events, agents) into
// view state without inventing ordering, pairing, or history. The Hub is the source of truth: this only normalizes, merges
// deltas by message ID, and matches an active task to a Habblaud live session by an exact identifier
// (`executorSessionId` publicado pelo orquestrador), never by transcript text.

export interface MaestroAgent {
  id: string;
  projectId: string;
  displayName: string;
  avatar?: string;
  executor?: string;
  /** Absolute project folder of the agent (files it produces live under it). */
  projectRoot?: string;
  workingDirectory?: string;
}

export interface MaestroSession {
  sessionId: string;
  agentId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface MaestroAttachment {
  id: string;
  name: string;
  contentType?: string;
  url?: string;
}

export interface MaestroPlan {
  summary: string;
  steps: readonly string[];
  planFileUrl?: string;
  planFileName?: string;
  planId?: string;
  version: number;
  approvalStatus?: string;
  executionTaskId?: string;
}

export interface MaestroMessage {
  rowId: number;
  messageId: string;
  role: string;
  content: string;
  createdAt: number;
  state: string;
  taskId?: string;
  attachments: readonly MaestroAttachment[];
  plan?: MaestroPlan;
  deliveryStatus?: string;
  timelineEvent: boolean;
  taskSequence?: number;
  taskEventName?: string;
  taskData?: Record<string, unknown>;
}

export interface MaestroExecution {
  taskId: string;
  title?: string;
  status?: string;
  panelStatus?: string;
  progress?: number;
  stage?: string;
  sessionId?: string;
  activity?: string;
}

export interface MaestroHistory {
  sessionId: string;
  busy: boolean;
  messages: MaestroMessage[];
  executions: MaestroExecution[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export function normalizeAgents(body: unknown): MaestroAgent[] {
  if (!Array.isArray(body)) return [];
  const out: MaestroAgent[] = [];
  for (const row of body) {
    if (!isObj(row)) continue;
    const id = str(row.id);
    if (!id) continue;
    out.push({
      id,
      projectId: str(row.projectId) ?? str(row.project) ?? id,
      displayName: str(row.displayName) ?? str(row.name) ?? id,
      avatar: str(row.avatar),
      executor: str(row.executor),
      projectRoot: str(row.projectRoot),
      workingDirectory: str(row.workingDirectory),
    });
  }
  return out;
}

export function normalizeSessions(body: unknown): MaestroSession[] {
  const rows = Array.isArray(body) ? body : isObj(body) && Array.isArray(body.items) ? body.items : [];
  const out: MaestroSession[] = [];
  for (const row of rows) {
    if (!isObj(row)) continue;
    const sessionId = str(row.sessionId);
    const agentId = str(row.agentId);
    if (!sessionId || !agentId) continue;
    out.push({
      sessionId,
      agentId,
      title: str(row.title) ?? '',
      createdAt: str(row.createdAt) ?? '',
      updatedAt: str(row.updatedAt) ?? '',
    });
  }
  return out;
}

const nonEmpty = (v: unknown): string | undefined => {
  const s = str(v)?.trim();
  return s ? s : undefined;
};

/**
 * Plan card metadata from the Hub. Only a real plan (a plan file, a plan id or at least one step) yields a card: an
 * empty or placeholder 'plan' object on an ordinary message ("Tarefa enfileirada", "Vou começar"...) must not render
 * approve/adjust controls. Steps are trimmed and de-duplicated so the card never repeats the same line.
 */
export function normalizePlan(value: unknown): MaestroPlan | undefined {
  if (!isObj(value)) return undefined;
  const raw = Array.isArray(value.steps) ? value.steps : Array.isArray(value.planCardSteps) ? value.planCardSteps : [];
  const steps: string[] = [];
  for (const step of raw) {
    const text = nonEmpty(step);
    if (text && !steps.includes(text)) steps.push(text);
  }
  const planFileUrl = nonEmpty(value.planFileUrl) ?? nonEmpty(value.planPath);
  const planFileName = nonEmpty(value.planFileName);
  const planId = nonEmpty(value.planId);
  if (!planFileUrl && !planFileName && !planId && !steps.length) return undefined;
  return {
    summary: str(value.summary)?.trim() ?? '',
    steps,
    planFileUrl,
    planFileName,
    planId,
    version: num(value.version) ?? 1,
    approvalStatus: str(value.approvalStatus),
    executionTaskId: str(value.executionTaskId),
  };
}

function normalizeAttachment(value: unknown): MaestroAttachment | undefined {
  if (!isObj(value)) return undefined;
  const id = str(value.id);
  if (!id) return undefined;
  return { id, name: str(value.name) ?? id, contentType: str(value.contentType) ?? str(value.mimeType), url: str(value.url) };
}

export function normalizeMessage(value: unknown, fallbackRow = 0): MaestroMessage | undefined {
  if (!isObj(value)) return undefined;
  const messageId = str(value.messageId);
  const content = str(value.content);
  if (!messageId || content === undefined) return undefined;
  const attachments = Array.isArray(value.attachments)
    ? value.attachments.map(normalizeAttachment).filter((a): a is MaestroAttachment => !!a)
    : [];
  return {
    rowId: num(value.rowId) ?? fallbackRow,
    messageId,
    role: str(value.role) ?? 'agent',
    content,
    createdAt: num(value.createdAt) ?? 0,
    state: str(value.state) ?? 'sent',
    taskId: str(value.taskId),
    attachments,
    plan: normalizePlan(value.plan),
    deliveryStatus: str(value.deliveryStatus),
    timelineEvent: value.timelineEvent === true,
    taskSequence: num(value.taskSequence),
    taskEventName: str(value.taskEventName),
    taskData: isObj(value.taskData) ? value.taskData : undefined,
  };
}

const ACTIVE_EXECUTION_STATUSES = new Set(['queued', 'working', 'verifying', 'waiting']);

/** Execution still occupying the agent (the Hub panel lane keeps these visible). */
export function isActiveExecution(execution: MaestroExecution): boolean {
  return ACTIVE_EXECUTION_STATUSES.has((execution.panelStatus ?? '').trim().toLowerCase());
}

function normalizeExecution(value: unknown): MaestroExecution | undefined {
  if (!isObj(value)) return undefined;
  const taskId = str(value.taskId);
  if (!taskId) return undefined;
  return {
    taskId,
    title: str(value.title),
    status: str(value.status),
    panelStatus: str(value.panelStatus),
    progress: num(value.progress),
    stage: str(value.stage),
    sessionId: str(value.sessionId),
    activity: str(value.activity),
  };
}

/** Task timeline lines (status/executor/stage events), as opposed to chat turns. */
export function isTimelineMessage(message: MaestroMessage): boolean {
  return message.timelineEvent || !!message.taskEventName;
}

/**
 * Chronological order of the raw rows. Timeline events carry synthetic rowIds (task-local, >= 2e12, repeated across
 * tasks), so rowId is NOT comparable with chat rows: ordering is by createdAt. A row without createdAt inherits the time
 * of the row before it (arrival order). Ties: taskSequence between timeline lines of one task, rowId between chat turns,
 * otherwise the arrival order (the sort is stable).
 */
function sortByTime(messages: readonly MaestroMessage[]): MaestroMessage[] {
  let carried = 0;
  const keyed = messages.map((message) => {
    if (message.createdAt > 0) carried = message.createdAt;
    return { message, at: carried };
  });
  keyed.sort((a, b) => {
    if (a.at !== b.at) return a.at - b.at;
    const x = a.message;
    const y = b.message;
    const xt = isTimelineMessage(x);
    if (xt !== isTimelineMessage(y)) return 0;
    if (!xt) return x.rowId - y.rowId;
    if (x.taskId === y.taskId && x.taskSequence !== undefined && y.taskSequence !== undefined) return x.taskSequence - y.taskSequence;
    return 0;
  });
  return keyed.map((entry) => entry.message);
}

/**
 * Conversation order. Chat turns stay in strict chronological order. Timeline lines of a task stay anchored to that
 * task: a line is never placed after the first chat turn that follows the task's anchor and does not belong to the task
 * (the anchor is the task's last chat turn, or its earliest timeline line when no chat turn carries the taskId). So a
 * late event of an old task (e.g. "Task cancelled" one second after a new "oi") stays with its task instead of
 * leaking below the newer, unrelated conversation turn. Timeline lines without taskId keep plain chronological order.
 */
export function sortChronologically(messages: readonly MaestroMessage[]): MaestroMessage[] {
  const chrono = sortByTime(messages);
  const anchors = new Map<string, number>();
  chrono.forEach((message, index) => {
    if (!message.taskId) return;
    if (!isTimelineMessage(message)) anchors.set(message.taskId, index);
  });
  chrono.forEach((message, index) => {
    if (message.taskId && isTimelineMessage(message) && !anchors.has(message.taskId)) anchors.set(message.taskId, index);
  });
  const boundaries = new Map<string, number>();
  for (const [taskId, anchor] of anchors) {
    let boundary = -1;
    for (let i = anchor + 1; i < chrono.length; i++) {
      const row = chrono[i]!;
      if (!isTimelineMessage(row) && row.taskId !== taskId) {
        boundary = i;
        break;
      }
    }
    boundaries.set(taskId, boundary);
  }
  const moved = new Map<number, MaestroMessage[]>();
  const skip = new Set<number>();
  chrono.forEach((message, index) => {
    if (!message.taskId || !isTimelineMessage(message)) return;
    const boundary = boundaries.get(message.taskId) ?? -1;
    if (boundary < 0 || index < boundary) return;
    skip.add(index);
    moved.set(boundary, [...(moved.get(boundary) ?? []), message]);
  });
  if (!skip.size) return chrono;
  const out: MaestroMessage[] = [];
  chrono.forEach((message, index) => {
    const before = moved.get(index);
    if (before) out.push(...before);
    if (!skip.has(index)) out.push(message);
  });
  return out;
}

/**
 * Hub history. The Hub already returns rows in chronological order; we keep that and re-sort by createdAt for safety.
 * A repeated message (same messageId) keeps its latest version without duplication.
 */
export function normalizeHistory(body: unknown): MaestroHistory {
  if (!isObj(body)) return { sessionId: '', busy: false, messages: [], executions: [] };
  const rows = Array.isArray(body.messages) ? body.messages : [];
  const byId = new Map<string, MaestroMessage>();
  rows.forEach((row, index) => {
    const message = normalizeMessage(row, index);
    if (message) byId.set(message.messageId, message);
  });
  const messages = sortChronologically([...byId.values()]);
  const executionsRaw = isObj(body.executions) ? Object.values(body.executions) : Array.isArray(body.executions) ? body.executions : [];
  const executions = executionsRaw.map(normalizeExecution).filter((e): e is MaestroExecution => !!e);
  return { sessionId: str(body.sessionId) ?? '', busy: body.busy === true, messages, executions };
}

/** Merges a message delta/update: an existing messageId is replaced in place, a new one is placed chronologically. */
export function mergeMessage(messages: readonly MaestroMessage[], message: MaestroMessage): MaestroMessage[] {
  const at = messages.findIndex((m) => m.messageId === message.messageId);
  const next = [...messages];
  if (at >= 0) next[at] = message;
  else next.push(message);
  return sortChronologically(next);
}

export interface MaestroStreamEvent {
  event: string;
  data: unknown;
}

/** Conversation state after a panel SSE event (`chat.delta`, `chat.busy`). */
export function applyChatStreamEvent(
  history: MaestroHistory,
  agentId: string,
  evt: MaestroStreamEvent,
): MaestroHistory {
  if (!isObj(evt.data)) return history;
  const data = evt.data;
  if (evt.event === 'chat.delta') {
    if (str(data.agentId) !== agentId) return history;
    const sessionId = str(data.sessionId);
    if (!sessionId || sessionId !== history.sessionId) return history;
    const message = normalizeMessage(data.message);
    if (!message) return history;
    return { ...history, messages: mergeMessage(history.messages, message) };
  }
  if (evt.event === 'chat.busy') {
    if (str(data.agentId) !== agentId) return history;
    if (str(data.sessionId) !== history.sessionId) return history;
    return { ...history, busy: data.busy === true };
  }
  return history;
}

/** Plan ready for approval (not yet approved and without an execution task). */
export function isPlanApprovable(plan: MaestroPlan | undefined): boolean {
  if (!plan) return false;
  if (plan.approvalStatus === 'approved' || plan.approvalStatus === 'done') return false;
  if (plan.executionTaskId) return false;
  return true;
}

/**
 * The message body is hidden when the plan card already shows the same content (summary/steps), so the plan text never
 * appears twice in the bubble. Without steps or summary the body is the only description and stays visible.
 */
export function hidesContentForPlan(message: MaestroMessage): boolean {
  const plan = message.plan;
  if (!plan) return false;
  return plan.steps.length > 0 || (!!plan.summary && plan.summary.trim() === message.content.trim());
}

/** Plan path accepted by the Hub plan-content endpoint (relative to the maestro root, forward slashes). */
export function planPathForFetch(path: string): string {
  const trimmed = path.trim().replace(/\\/g, '/');
  const idx = trimmed.toLowerCase().indexOf('workspaces/');
  if (idx >= 0) return trimmed.slice(idx);
  return trimmed.replace(/^\/+/, '');
}

// ---------------------------------------------------------------- session titles

const DEFAULT_SESSION_TITLES = new Set(['', 'nova conversa', 'new conversation', 'nueva conversación', 'nouvelle conversation']);
export const SESSION_TITLE_MAX = 60;

/** A session that still has the Hub's placeholder title (it gets the first message as title). */
export function isDefaultSessionTitle(title: string | undefined): boolean {
  return DEFAULT_SESSION_TITLES.has((title ?? '').trim().toLowerCase());
}

/** Title the Hub derives from the first message: single line, cut at SESSION_TITLE_MAX with "...". */
export function provisionalSessionTitle(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= SESSION_TITLE_MAX) return line;
  return line.slice(0, SESSION_TITLE_MAX - 3).trimEnd() + '...';
}

/** Renames the session right after its first message is sent, so the tab does not keep "Nova conversa" until a reload. */
export function applyFirstMessageTitle(sessions: readonly MaestroSession[], sessionId: string, text: string): MaestroSession[] {
  const title = provisionalSessionTitle(text);
  if (!title) return [...sessions];
  return sessions.map((s) => (s.sessionId === sessionId && isDefaultSessionTitle(s.title) ? { ...s, title } : s));
}

/** Fresh Hub session list, keeping a local provisional title while the Hub still reports the placeholder. */
export function mergeSessionTitles(fresh: readonly MaestroSession[], local: readonly MaestroSession[]): MaestroSession[] {
  const byId = new Map(local.map((s) => [s.sessionId, s] as const));
  return fresh.map((s) => {
    const prev = byId.get(s.sessionId);
    return isDefaultSessionTitle(s.title) && prev && !isDefaultSessionTitle(prev.title) ? { ...s, title: prev.title } : s;
  });
}

// ---------------------------------------------------------------- optimistic message placement

/** Highest rowId among chat turns; timeline lines use synthetic rowIds and must not count. */
export function lastChatRowId(messages: readonly MaestroMessage[]): number {
  return messages.reduce((max, m) => (isTimelineMessage(m) ? max : Math.max(max, m.rowId)), -1);
}

/**
 * Index where the optimistic user message goes: right after what existed when it was sent. Only the trailing run of
 * rows newer than the send point (a chat turn with a newer rowId or a timeline line created after sentAt) renders
 * below it; an old task's late line anchored higher up never pulls the pending message away from the bottom.
 */
export function pendingInsertIndex(messages: readonly MaestroMessage[], sentAfterRowId: number, sentAt = Number.POSITIVE_INFINITY): number {
  let idx = messages.length;
  while (idx > 0) {
    const m = messages[idx - 1]!;
    const newer = isTimelineMessage(m) ? m.createdAt > sentAt : m.rowId > sentAfterRowId;
    if (!newer) break;
    idx--;
  }
  return idx;
}

/** The Hub already persisted the optimistic message (same text, newer than the send point). */
export function isPendingEchoed(messages: readonly MaestroMessage[], sentAfterRowId: number, text: string): boolean {
  const wanted = text.trim();
  return !!wanted && messages.some((m) => m.role === 'user' && !isTimelineMessage(m) && m.rowId > sentAfterRowId && m.content.trim() === wanted);
}

/** Last user message with the request (for "Tentar de novo"). */
export function lastUserMessage(messages: readonly MaestroMessage[]): MaestroMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') return messages[i];
  }
  return undefined;
}

// ---------------------------------------------------------------- correlação (Fase 3)

/** Habblaud agent with its provider session (Codex/Cursor/OpenCode). */
export interface ProviderAgentRef {
  id: string;
  provider?: string;
  sessionId: string;
}

/** Provider identifier published by the Hub for an active task. */
export interface ExecutorSessionRef {
  taskId: string;
  executorSessionId: string;
  executor?: string;
}

/** History events `orchestrator.executor` that carry the `executorSessionId` do orquestrador. */
export function extractExecutorSessions(messages: readonly MaestroMessage[]): ExecutorSessionRef[] {
  const out: ExecutorSessionRef[] = [];
  for (const message of messages) {
    if (message.taskEventName !== 'orchestrator.executor' || !message.taskId || !message.taskData) continue;
    const executorSessionId = str(message.taskData.executorSessionId);
    if (!executorSessionId) continue;
    const executor = str(message.taskData.executor) ?? str(message.taskData.model);
    out.push({ taskId: message.taskId, executorSessionId, executor });
  }
  return out;
}

const PROVIDERS = ['codex', 'cursor', 'opencode', 'claude'] as const;

function executorProvider(executor: string | undefined): string | undefined {
  const value = (executor ?? '').toLowerCase();
  return PROVIDERS.find((p) => value.includes(p));
}

/**
 * Matches each active task to a Habblaud agent by exact provider session. Without an identifier, a matching session
 * or a unique candidate, the task gets no link: matching is never inferred from text.
 */
export function correlateExecutorSessions(
  refs: readonly ExecutorSessionRef[],
  agents: readonly ProviderAgentRef[],
): Map<string, string> {
  const bySession = new Map<string, ProviderAgentRef[]>();
  for (const agent of agents) {
    if (!agent.sessionId) continue;
    bySession.set(agent.sessionId, [...(bySession.get(agent.sessionId) ?? []), agent]);
  }
  const links = new Map<string, string>();
  for (const ref of refs) {
    const candidates = bySession.get(ref.executorSessionId) ?? [];
    const provider = executorProvider(ref.executor);
    const preferred = provider ? candidates.filter((a) => a.provider === provider) : candidates;
    const chosen = preferred.length === 1 ? preferred[0] : candidates.length === 1 ? candidates[0] : undefined;
    if (chosen) links.set(ref.taskId, chosen.id);
  }
  return links;
}

// ---------------------------------------------------------------- drawer preferences

export const MAESTRO_DRAWER_WIDTH_KEY = 'habblaud.maestro.width';
export const MAESTRO_DRAWER_WIDTH_MIN = 360;
export const MAESTRO_DRAWER_WIDTH_MAX = 760;
export const MAESTRO_DRAWER_WIDTH_DEFAULT = 440;

export function clampDrawerWidth(width: number): number {
  if (!Number.isFinite(width)) return MAESTRO_DRAWER_WIDTH_DEFAULT;
  return Math.min(MAESTRO_DRAWER_WIDTH_MAX, Math.max(MAESTRO_DRAWER_WIDTH_MIN, Math.round(width)));
}

export interface WidthStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function loadDrawerWidth(storage?: WidthStorage | null): number {
  const raw = storage?.getItem(MAESTRO_DRAWER_WIDTH_KEY);
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) ? clampDrawerWidth(parsed) : MAESTRO_DRAWER_WIDTH_DEFAULT;
}

export function saveDrawerWidth(width: number, storage?: WidthStorage | null): number {
  const next = clampDrawerWidth(width);
  try {
    storage?.setItem(MAESTRO_DRAWER_WIDTH_KEY, String(next));
  } catch {
    // localStorage unavailable (private mode): the width applies only to this session.
  }
  return next;
}

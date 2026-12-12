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

function normalizePlan(value: unknown): MaestroPlan | undefined {
  if (!isObj(value)) return undefined;
  const steps = Array.isArray(value.steps) ? value.steps.filter((s): s is string => typeof s === 'string') : [];
  return {
    summary: str(value.summary) ?? '',
    steps,
    planFileUrl: str(value.planFileUrl),
    planFileName: str(value.planFileName),
    planId: str(value.planId),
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
    taskEventName: str(value.taskEventName),
    taskData: isObj(value.taskData) ? value.taskData : undefined,
  };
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

/**
 * Hub history. Ordering comes from the server (position/rowId); rowId only breaks ties for stable rendering. A
 * repeated message (same messageId) keeps its latest version without duplication.
 */
export function normalizeHistory(body: unknown): MaestroHistory {
  if (!isObj(body)) return { sessionId: '', busy: false, messages: [], executions: [] };
  const rows = Array.isArray(body.messages) ? body.messages : [];
  const byId = new Map<string, MaestroMessage>();
  rows.forEach((row, index) => {
    const message = normalizeMessage(row, index);
    if (message) byId.set(message.messageId, message);
  });
  const messages = [...byId.values()].sort((a, b) => a.rowId - b.rowId);
  const executionsRaw = isObj(body.executions) ? Object.values(body.executions) : Array.isArray(body.executions) ? body.executions : [];
  const executions = executionsRaw.map(normalizeExecution).filter((e): e is MaestroExecution => !!e);
  return { sessionId: str(body.sessionId) ?? '', busy: body.busy === true, messages, executions };
}

/** Merges a message delta/update without changing canonical order. */
export function mergeMessage(messages: readonly MaestroMessage[], message: MaestroMessage): MaestroMessage[] {
  const next = messages.filter((m) => m.messageId !== message.messageId);
  next.push(message);
  return next.sort((a, b) => a.rowId - b.rowId);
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

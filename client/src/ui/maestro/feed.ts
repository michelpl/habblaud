// Cursor-style feed of the dev-maestro chat: turns the Hub's chat rows and task timeline lines into the blocks the
// drawer renders. Conversation turns stay as bubbles; each task's timeline lines become an inline feed inside that
// task's turn (thoughts, narration, Running/Ran/Failed steps paired by call id, a single outcome line). Status
// plumbing (claimed/finished pings, "Na fila:" rows, duplicate final messages) is dropped, and nothing here exposes
// progress percentages or raw Hub event names. Pure: no DOM, no i18n (the drawer localizes the labels).
import { isTimelineMessage, type MaestroExecution, type MaestroHistory, type MaestroMessage, type MaestroPlan } from './maestro-model';

export type TaskState = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export type StepKind = 'read' | 'search' | 'edit' | 'create' | 'run' | 'web' | 'other';
export type StepState = 'running' | 'ran' | 'failed';

export type FeedItem =
  | { kind: 'thought'; key: string; durationMs?: number; text: string }
  | { kind: 'narration'; key: string; text: string }
  | {
      kind: 'step';
      key: string;
      itemId: string;
      stepKind: StepKind;
      label: string;
      command?: string;
      output?: string;
      error?: string;
      state: StepState;
      startedAt: number;
    }
  | { kind: 'outcome'; key: string; state: 'cancelled' | 'failed'; reason?: string; detail?: string }
  | { kind: 'notice'; key: string; text: string };

export type ChatBlock =
  | { type: 'message'; key: string; message: MaestroMessage }
  | { type: 'feed'; key: string; taskId: string; items: FeedItem[] }
  | { type: 'activity'; key: string; taskId: string; state: 'queued' | 'running'; label?: string; startedAt?: number };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const TERMINAL: ReadonlySet<TaskState> = new Set(['completed', 'failed', 'cancelled']);
export const isTerminalTask = (state: TaskState | undefined): boolean => !!state && TERMINAL.has(state);

/** Hub execution status (status or panelStatus) as a task state; unknown values yield undefined. */
export function executionTaskState(execution: MaestroExecution): TaskState | undefined {
  for (const raw of [execution.status, execution.panelStatus]) {
    const s = (raw ?? '').trim().toLowerCase();
    if (s === 'queued' || s === 'pending') return 'queued';
    if (s === 'working' || s === 'running' || s === 'verifying' || s === 'claimed') return 'running';
    if (s === 'waiting' || s === 'waiting_input' || s === 'awaiting_approval') return 'waiting';
    if (s === 'done' || s === 'completed' || s === 'succeeded') return 'completed';
    if (s === 'failed' || s === 'error') return 'failed';
    if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  }
  return undefined;
}

// ---------------------------------------------------------------- status plumbing

const QUEUE_ROW = /^\s*(na fila:|preparando plano:|tarefa enfileirada\b)/i;

/** System chat rows that only echo queue/routing state ("Na fila: ...", "Preparando plano: ..."): hidden in the chat. */
export function isPlumbingRow(message: MaestroMessage): boolean {
  return !isTimelineMessage(message) && message.role === 'system' && QUEUE_ROW.test(message.content);
}

type StatusMeaning = { omit: true } | { outcome: 'cancelled' | 'failed'; reason?: string } | { terminal: 'completed' } | { notice: string };

const OMIT_STATUS = /^(task claimed|task started|task queued|aguardando sua (ação|aprovação)|waiting for input|em andamento|executando)\.?$/i;
const DONE_STATUS = /^(task finished|task completed|conclu[ií]d[ao]|tarefa conclu[ií]da|done|completed)\.?$/i;
const CANCEL_STATUS = /^(task cancell?ed|cancelad[ao]|cancell?ed)\.?$/i;
const FAIL_STATUS = /^(falhou|failed|task failed)\b\s*[·:-]?\s*/i;

function statusMeaning(text: string): StatusMeaning {
  const t = text.trim();
  if (!t || OMIT_STATUS.test(t)) return { omit: true };
  if (DONE_STATUS.test(t)) return { terminal: 'completed' };
  if (CANCEL_STATUS.test(t)) return { outcome: 'cancelled' };
  if (FAIL_STATUS.test(t)) return { outcome: 'failed', reason: firstLine(t.replace(FAIL_STATUS, '')) };
  return { notice: firstLine(t) };
}

function firstLine(text: string, max = 200): string {
  const line = text.trim().split(/\r?\n/)[0]!.trim();
  return line.length > max ? line.slice(0, max - 1).trimEnd() + '…' : line;
}

/** Task states derived from the timeline (terminal events) merged with the Hub executions; a terminal timeline event wins over a stale non-terminal execution. */
export function taskStates(history: Pick<MaestroHistory, 'messages' | 'executions'>): Map<string, TaskState> {
  const fromTimeline = new Map<string, TaskState>();
  for (const m of history.messages) {
    if (!m.taskId || !isTimelineMessage(m)) continue;
    const name = m.taskEventName ?? '';
    if (name === 'orchestrator.failure') fromTimeline.set(m.taskId, 'failed');
    else if (name === 'task.status_changed' || name === 'orchestrator.stage') {
      const meaning = statusMeaning(m.content);
      if ('outcome' in meaning) fromTimeline.set(m.taskId, meaning.outcome);
      else if ('terminal' in meaning && !fromTimeline.has(m.taskId)) fromTimeline.set(m.taskId, 'completed');
    }
  }
  const out = new Map<string, TaskState>();
  for (const e of history.executions) {
    const state = executionTaskState(e);
    if (state) out.set(e.taskId, state);
  }
  for (const [taskId, state] of fromTimeline) {
    if (!isTerminalTask(out.get(taskId))) out.set(taskId, state);
  }
  return out;
}

// ---------------------------------------------------------------- plan card

export type PlanCardState = 'approvable' | 'approved' | 'executing' | 'done' | 'failed' | 'cancelled' | 'dismissed';

/** What the plan card shows: approve/adjust only while the plan really awaits approval; otherwise a status badge. */
export function planCardState(plan: MaestroPlan, taskState: TaskState | undefined, executionState?: TaskState): PlanCardState {
  const status = (plan.approvalStatus ?? '').trim().toLowerCase();
  if (status === 'cancelled' || status === 'canceled') return 'cancelled';
  if (status === 'dismissed' || status === 'superseded') return 'dismissed';
  if (status === 'failed') return 'failed';
  if (status === 'done' || status === 'executed' || status === 'completed') return 'done';
  if (status === 'executing') return 'executing';
  if (status === 'approved' || plan.executionTaskId) {
    if (executionState === 'completed') return 'done';
    if (executionState === 'failed') return 'failed';
    if (executionState === 'cancelled') return 'cancelled';
    if (executionState === 'running' || executionState === 'queued') return 'executing';
    return 'approved';
  }
  if (taskState === 'cancelled') return 'cancelled';
  if (taskState === 'failed') return 'failed';
  if (taskState === 'completed') return 'done';
  return 'approvable';
}

// ---------------------------------------------------------------- feed items

const STEP_KINDS: readonly StepKind[] = ['read', 'search', 'edit', 'create', 'run', 'web', 'other'];

function stepKind(value: unknown): StepKind {
  const k = (str(value) ?? '').toLowerCase();
  if ((STEP_KINDS as readonly string[]).includes(k)) return k as StepKind;
  if (k === 'write' || k === 'patch') return 'edit';
  if (k === 'shell' || k === 'command' || k === 'exec') return 'run';
  if (k === 'grep' || k === 'glob' || k === 'list') return 'search';
  return 'other';
}

function stepState(value: unknown): StepState {
  const s = (str(value) ?? '').toLowerCase();
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'completed' || s === 'done' || s === 'finished' || s === 'succeeded') return 'ran';
  return 'running';
}

export interface FeedOptions {
  /** Current state of each task (see taskStates). */
  states?: ReadonlyMap<string, TaskState>;
  /** Hub executions, for the active-run indicator. */
  executions?: readonly MaestroExecution[];
}

/**
 * Chat blocks in display order. Input must already be in conversation order (sortChronologically): timeline lines of a
 * task are anchored to that task, so its feed never lands below a newer unrelated turn. Contiguous lines of one task
 * form one feed block; a step start and its finish (same callId) are one line whose state changes in place.
 */
export function buildChatBlocks(messages: readonly MaestroMessage[], options: FeedOptions = {}): ChatBlock[] {
  const states = options.states ?? new Map<string, TaskState>();
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.taskId && !isTimelineMessage(m) && m.role !== 'user' && m.role !== 'system' && m.content.trim()) answered.add(m.taskId);
  }
  const blocks: ChatBlock[] = [];
  const steps = new Map<string, Extract<FeedItem, { kind: 'step' }>>();
  const outcomes = new Set<string>();
  let feed: Extract<ChatBlock, { type: 'feed' }> | null = null;

  const push = (taskId: string, item: FeedItem): void => {
    if (!feed || feed.taskId !== taskId) {
      feed = { type: 'feed', key: 'feed:' + taskId + ':' + item.key, taskId, items: [] };
      blocks.push(feed);
    }
    feed.items.push(item);
  };

  for (const m of messages) {
    if (!isTimelineMessage(m)) {
      if (isPlumbingRow(m)) continue;
      feed = null;
      blocks.push({ type: 'message', key: 'msg:' + m.messageId, message: m });
      continue;
    }
    const taskId = m.taskId ?? '';
    const data = isObj(m.taskData) ? m.taskData : {};
    const name = m.taskEventName ?? '';
    const key = taskId + ':' + m.messageId;
    if (name === 'executor.action') {
      const itemId = str(data.callId) ?? str(data.itemId) ?? m.messageId;
      const stepKey = taskId + ':' + itemId;
      const state = stepState(data.status);
      const existing = steps.get(stepKey);
      const output = str(data.output);
      const error = str(data.error) ?? str(data.failureReason);
      const command = str(data.detail) ?? str(data.command);
      if (existing) {
        existing.state = state === 'running' ? existing.state : state;
        if (output) existing.output = output;
        if (error) existing.error = error;
        if (command) existing.command = command;
        continue;
      }
      const step: Extract<FeedItem, { kind: 'step' }> = {
        kind: 'step',
        key: 'step:' + stepKey,
        itemId,
        stepKind: stepKind(data.kind),
        label: str(data.label) ?? (m.content.trim() || itemId),
        command,
        output,
        error,
        state,
        startedAt: m.createdAt,
      };
      steps.set(stepKey, step);
      push(taskId, step);
      continue;
    }
    if (name === 'executor.thought' || name === 'executor.reasoning' || name === 'executor.thinking') {
      push(taskId, { kind: 'thought', key: 'thought:' + key, durationMs: num(data.durationMs) ?? (num(data.duration) !== undefined ? num(data.duration)! * 1000 : undefined), text: m.content.trim() });
      continue;
    }
    if (name === 'executor.message') {
      if (data.final === true && answered.has(taskId)) continue;
      if (m.content.trim()) push(taskId, { kind: 'narration', key: 'narr:' + key, text: m.content.trim() });
      continue;
    }
    if (name === 'orchestrator.failure') {
      if (outcomes.has(taskId + ':failed')) continue;
      outcomes.add(taskId + ':failed');
      const reason = firstLine(str(data.failureReason) ?? m.content.replace(FAIL_STATUS, ''));
      push(taskId, { kind: 'outcome', key: 'out:' + taskId + ':failed', state: 'failed', reason, detail: str(data.diagnostics) });
      continue;
    }
    if (name === 'orchestrator.executor') continue;
    if (name === 'task.status_changed' || name === 'orchestrator.stage') {
      const meaning = statusMeaning(m.content);
      if ('outcome' in meaning) {
        if (outcomes.has(taskId + ':' + meaning.outcome)) continue;
        outcomes.add(taskId + ':' + meaning.outcome);
        push(taskId, { kind: 'outcome', key: 'out:' + taskId + ':' + meaning.outcome, state: meaning.outcome, reason: meaning.reason });
        continue;
      }
      if ('notice' in meaning) {
        // A stage line carrying the task result duplicates the agent's reply (or the failure outcome): skip it.
        if (name === 'orchestrator.stage' && (answered.has(taskId) || states.get(taskId) === 'failed' || str(data.result))) continue;
        push(taskId, { kind: 'notice', key: 'notice:' + key, text: meaning.notice });
      }
      continue;
    }
    // Unknown timeline events: show their text (never the raw event name); empty ones are dropped.
    if (m.content.trim()) push(taskId, { kind: 'notice', key: 'notice:' + key, text: firstLine(m.content) });
  }

  // A terminal task leaves no step Running (RT-FEED-24): completed closes them as Ran, failed/cancelled as Failed.
  for (const [stepKey, step] of steps) {
    if (step.state !== 'running') continue;
    const state = states.get(stepKey.slice(0, stepKey.indexOf(':')));
    if (state === 'completed') step.state = 'ran';
    else if (state === 'failed' || state === 'cancelled') {
      step.state = 'failed';
      step.error = step.error ?? 'interrupted';
    }
  }

  const out: ChatBlock[] = blocks.filter((b) => b.type !== 'feed' || b.items.length > 0);
  for (const execution of options.executions ?? []) {
    const state = states.get(execution.taskId) ?? executionTaskState(execution);
    if (state !== 'queued' && state !== 'running') continue;
    let at = -1;
    out.forEach((b, i) => {
      if ((b.type === 'feed' && b.taskId === execution.taskId) || (b.type === 'message' && b.message.taskId === execution.taskId)) at = i;
    });
    const running = [...steps.entries()].filter(([k, s]) => k.startsWith(execution.taskId + ':') && s.state === 'running').map(([, s]) => s);
    const newest = running[running.length - 1];
    const activity: ChatBlock = {
      type: 'activity',
      key: 'activity:' + execution.taskId,
      taskId: execution.taskId,
      state,
      label: newest ? newest.label : undefined,
      startedAt: newest ? newest.startedAt : undefined,
    };
    if (at < 0) out.push(activity);
    else out.splice(at + 1, 0, activity);
  }
  return out;
}

/** "3s", "1m 15s", "2h 3m" (no percentages, no fractional seconds). */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return h + 'h ' + m + 'm';
  if (m) return m + 'm ' + s + 's';
  return s + 's';
}

/** Elapsed label for a silent Running step: only from 30 s on (RT-FEED-13). */
export function runningElapsed(startedAt: number, now: number): string {
  if (!startedAt || now - startedAt < 30_000) return '';
  return formatDuration(now - startedAt);
}

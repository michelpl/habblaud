import { describe, expect, it } from 'vitest';
import { buildChatBlocks, formatDuration, isPlumbingRow, planCardState, runningElapsed, taskStates, type ChatBlock } from './feed';
import { normalizePlan, sortChronologically, type MaestroExecution, type MaestroMessage } from './maestro-model';

const chat = (rowId: number, role: string, content: string, createdAt: number, taskId?: string, extra: Partial<MaestroMessage> = {}): MaestroMessage => ({
  rowId,
  messageId: 'm' + rowId,
  role,
  content,
  createdAt,
  state: 'sent',
  attachments: [],
  timelineEvent: false,
  taskId,
  ...extra,
});

const tl = (seq: number, taskId: string, name: string, content: string, createdAt: number, taskData: Record<string, unknown> = {}): MaestroMessage => ({
  rowId: 2_000_000_000_000 + seq,
  messageId: 'tl:' + taskId + ':' + seq,
  role: 'system',
  content,
  createdAt,
  state: 'sent',
  attachments: [],
  timelineEvent: true,
  taskId,
  taskSequence: seq,
  taskEventName: name,
  taskData,
});

const shape = (blocks: ChatBlock[]) =>
  blocks.map((b) => (b.type === 'message' ? b.message.role + ':' + b.message.content : b.type === 'feed' ? 'feed[' + b.items.map((i) => i.kind + (i.kind === 'step' ? '=' + i.state : '')).join(',') + ']' : 'activity:' + b.state));

const exec = (taskId: string, status: string, panelStatus = status): MaestroExecution => ({ taskId, status, panelStatus, progress: 70, stage: 'done' });

describe('Cursor-style chat blocks', () => {
  it('renders a simple conversation as bubbles only (no feed, no run box)', () => {
    const blocks = buildChatBlocks([chat(1, 'user', 'oi', 10), chat(2, 'agent', 'Oi! Em que posso ajudar?', 11)]);
    expect(shape(blocks)).toEqual(['user:oi', 'agent:Oi! Em que posso ajudar?']);
  });

  it('puts the task feed inline between the request and the reply, dropping status plumbing and duplicates', () => {
    const t = 'tsk_a';
    const messages = sortChronologically([
      chat(1, 'user', 'Crie o arquivo', 100, t),
      chat(2, 'system', 'Na fila: Crie o arquivo', 101, t),
      tl(2, t, 'task.status_changed', 'Task claimed', 102),
      tl(3, t, 'executor.message', 'Vou ler o AGENTS.md primeiro.', 103),
      tl(4, t, 'executor.action', 'AGENTS.md', 104, { callId: 'call_1', kind: 'read', label: 'AGENTS.md', status: 'started' }),
      tl(5, t, 'executor.action', 'AGENTS.md', 105, { callId: 'call_1', kind: 'read', label: 'AGENTS.md', status: 'completed' }),
      tl(6, t, 'executor.action', 'echo ok', 106, { callId: 'call_2', kind: 'run', label: 'echo ok', detail: 'echo ok > tmp/x', status: 'completed' }),
      tl(7, t, 'executor.message', 'Arquivo criado.', 107, { final: true }),
      tl(8, t, 'task.status_changed', 'Concluída', 108),
      chat(3, 'agent', 'Arquivo criado.', 109, t),
    ]);
    const blocks = buildChatBlocks(messages, { states: taskStates({ messages, executions: [exec(t, 'completed', 'done')] }) });
    expect(shape(blocks)).toEqual(['user:Crie o arquivo', 'feed[narration,step=ran,step=ran]', 'agent:Arquivo criado.']);
    const feed = blocks[1] as Extract<ChatBlock, { type: 'feed' }>;
    const step = feed.items[1]!;
    expect(step.kind === 'step' && step.itemId).toBe('call_1');
    const run = feed.items[2]!;
    expect(run.kind === 'step' && run.command).toBe('echo ok > tmp/x');
    expect(JSON.stringify(blocks)).not.toMatch(/task\.status_changed|orchestrator\.stage|Task claimed|Na fila/);
  });

  it('hides "Na fila:" and "Preparando plano:" system rows', () => {
    expect(isPlumbingRow(chat(1, 'system', 'Na fila: Na fila: x', 1))).toBe(true);
    expect(isPlumbingRow(chat(1, 'system', 'Preparando plano: x', 1))).toBe(true);
    expect(isPlumbingRow(chat(1, 'agent', 'Na fila: x', 1))).toBe(false);
  });

  it('keeps a late cancellation anchored to the plan turn, never below a newer "oi", and marks the plan cancelled', () => {
    const t = 'tsk_plan';
    const plan = normalizePlan({ summary: 'Plano', steps: ['Criar `tmp/healthcheck.sh`'], planId: 'p1' });
    const messages = sortChronologically([
      chat(10, 'user', 'plano: healthcheck', 1000, t),
      chat(11, 'system', 'Preparando plano: plano: healthcheck', 1001, t),
      tl(2, t, 'task.status_changed', 'Task claimed', 1002),
      tl(4, t, 'executor.message', '## Summary', 1003, { final: true }),
      tl(8, t, 'task.status_changed', 'Aguardando sua ação', 1004),
      chat(12, 'agent', 'Plano', 1005, t, { plan }),
      chat(13, 'user', 'oi', 1006),
      chat(14, 'agent', 'Oi!', 1007),
      tl(9, t, 'task.status_changed', 'Task cancelled', 1008),
      tl(900000, t, 'orchestrator.stage', 'Cancelada', 1008, { summary: 'Cancelada', result: 'Cancelada' }),
    ]);
    const executions = [exec(t, 'waiting', 'waiting')];
    const states = taskStates({ messages, executions });
    expect(states.get(t)).toBe('cancelled');
    const blocks = buildChatBlocks(messages, { states, executions });
    expect(shape(blocks)).toEqual(['user:plano: healthcheck', 'agent:Plano', 'feed[outcome]', 'user:oi', 'agent:Oi!']);
    expect(planCardState(plan!, states.get(t))).toBe('cancelled');
  });

  it('closes open steps of a terminal task: Ran when completed, Failed (interrupted) when cancelled', () => {
    const started = (t: string) => tl(1, t, 'executor.action', 'x', 1, { callId: 'c1', kind: 'edit', label: 'x', status: 'started' });
    const done = buildChatBlocks([started('a')], { states: new Map([['a', 'completed']]) });
    expect(shape(done)).toEqual(['feed[step=ran]']);
    const cancelled = buildChatBlocks([started('b')], { states: new Map([['b', 'cancelled']]) });
    const step = (cancelled[0] as Extract<ChatBlock, { type: 'feed' }>).items[0]!;
    expect(step.kind === 'step' && [step.state, step.error]).toEqual(['failed', 'interrupted']);
    const running = buildChatBlocks([started('c')], { states: new Map([['c', 'running']]) });
    expect(shape(running)).toEqual(['feed[step=running]']);
  });

  it('shows one failure outcome per task with its reason', () => {
    const t = 'tsk_f';
    const blocks = buildChatBlocks([
      tl(1, t, 'orchestrator.failure', 'Falhou: codex rejeitado', 1, { failureReason: 'codex (exit-1): boom\nmore', diagnostics: 'Attempts: codex' }),
      tl(2, t, 'task.status_changed', 'Falhou · codex (exit-1): boom', 2),
    ]);
    expect(shape(blocks)).toEqual(['feed[outcome]']);
    const outcome = (blocks[0] as Extract<ChatBlock, { type: 'feed' }>).items[0]!;
    expect(outcome.kind === 'outcome' && [outcome.state, outcome.reason, outcome.detail]).toEqual(['failed', 'codex (exit-1): boom', 'Attempts: codex']);
  });

  it('shows the active indicator only while a task is queued or running, inside its turn', () => {
    const t = 'tsk_r';
    const messages = [chat(1, 'user', 'faça algo', 1, t), tl(1, t, 'executor.action', 'npm test', 2, { callId: 'c', kind: 'run', label: 'npm test', status: 'started' }), chat(2, 'user', 'outra', 3)];
    const running = buildChatBlocks(messages, { states: new Map([[t, 'running']]), executions: [exec(t, 'working')] });
    expect(shape(running)).toEqual(['user:faça algo', 'feed[step=running]', 'activity:running', 'user:outra']);
    const activity = running[2] as Extract<ChatBlock, { type: 'activity' }>;
    expect(activity.label).toBe('npm test');
    for (const status of ['completed', 'cancelled', 'failed', 'waiting']) {
      const blocks = buildChatBlocks(messages, { states: taskStates({ messages, executions: [exec(t, status)] }), executions: [exec(t, status)] });
      expect(blocks.some((b) => b.type === 'activity')).toBe(false);
    }
  });

  it('never carries progress percentages into the chat blocks', () => {
    const t = 'tsk_p';
    const messages = [chat(1, 'user', 'x', 1, t), chat(2, 'agent', 'feito', 2, t)];
    const blocks = buildChatBlocks(messages, { executions: [exec(t, 'working')], states: new Map([[t, 'running']]) });
    expect(JSON.stringify(blocks)).not.toMatch(/\d+%|progress/);
  });
});

describe('plan card state', () => {
  const plan = normalizePlan({ summary: 's', steps: ['a'], planId: 'p' })!;
  it('offers approval only while the plan awaits it', () => {
    expect(planCardState(plan, 'waiting')).toBe('approvable');
    expect(planCardState(plan, undefined)).toBe('approvable');
    expect(planCardState(plan, 'cancelled')).toBe('cancelled');
    expect(planCardState(plan, 'failed')).toBe('failed');
    expect(planCardState({ ...plan, approvalStatus: 'approved' }, 'waiting')).toBe('approved');
    expect(planCardState({ ...plan, executionTaskId: 'tsk_e' }, 'completed', 'running')).toBe('executing');
    expect(planCardState({ ...plan, executionTaskId: 'tsk_e' }, 'completed', 'completed')).toBe('done');
    expect(planCardState({ ...plan, approvalStatus: 'dismissed' }, 'waiting')).toBe('dismissed');
  });
});

describe('durations', () => {
  it('formats like Cursor and shows elapsed time only after 30s', () => {
    expect(formatDuration(3000)).toBe('3s');
    expect(formatDuration(75_000)).toBe('1m 15s');
    expect(runningElapsed(1000, 29_000)).toBe('');
    expect(runningElapsed(1000, 32_000)).toBe('31s');
    expect(runningElapsed(0, 99_000)).toBe('');
  });
});

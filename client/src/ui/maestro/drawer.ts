// dev-maestro chat dentro do Habblaud, numa gaveta lateral isolada: não substitui nem reescreve o escritório, o
// terminal ou o monitoramento. O Hub é a fonte de verdade (histórico, ordem, planos, anexos, estado ocupado); este
// componente só apresenta e envia pedidos pelo proxy /api/maestro/*. A sessão ao vivo do Habblaud é ligada à tarefa
// ativa apenas por um identificador exato publicado pelo orquestrador (Fase 3).
import { tr } from '../../../../shared/i18n';
import { MaestroClient, type MaestroSendBody, type MaestroUploaded } from '../../net/maestro';
import type { UiComponent, UiContext } from '../context';
import { h, iconButton, setHidden, setText } from '../dom';
import { ICONS } from '../icons';
import { safeLocalStorage } from '../prefs';
import {
  applyChatStreamEvent,
  correlateExecutorSessions,
  extractExecutorSessions,
  isPlanApprovable,
  loadDrawerWidth,
  MAESTRO_DRAWER_WIDTH_MAX,
  MAESTRO_DRAWER_WIDTH_MIN,
  saveDrawerWidth,
  type MaestroAgent,
  type MaestroHistory,
  type MaestroMessage,
  type MaestroSession,
  type MaestroStreamEvent,
  type ProviderAgentRef,
} from './maestro-model';
import './maestro.css';

const AGENT_KEY = 'habblaud.maestro.agent';
const emptyHistory = (): MaestroHistory => ({ sessionId: '', busy: false, messages: [], executions: [] });

export class MaestroDrawer implements UiComponent {
  readonly el: HTMLElement;
  readonly button: HTMLButtonElement;
  private readonly client: MaestroClient;
  private readonly storage = safeLocalStorage();
  private open = false;
  private width = loadDrawerWidth(this.storage);
  private agents: MaestroAgent[] = [];
  private agentId = '';
  private sessions: MaestroSession[] = [];
  private history: MaestroHistory = emptyHistory();
  private busy = false;
  private loading = false;
  private error = '';
  private routing = '';
  private sending = false;
  private pending: MaestroUploaded[] = [];
  private lastSend: { agentId: string; body: MaestroSendBody } | null = null;
  private closeEvents: (() => void) | null = null;
  private streamText = '';
  private nextMode: MaestroSendBody['mode'] = 'agent';
  private planContent: { path: string; text: string } | null = null;
  private probed = false;

  private readonly body: HTMLElement;
  private readonly agentSelect: HTMLSelectElement;
  private readonly sessionSelect: HTMLSelectElement;
  private readonly status: HTMLElement;
  private readonly messages: HTMLElement;
  private readonly composer: HTMLTextAreaElement;
  private readonly fileInput: HTMLInputElement;
  private readonly chips: HTMLElement;
  private readonly sendBtn: HTMLButtonElement;
  private readonly retryBtn: HTMLButtonElement;

  constructor(private readonly ctx: UiContext) {
    this.client = new MaestroClient();
    this.button = iconButton(ICONS.feed, tr('dev-maestro chat'), () => this.toggle(), 'ui-btn-maestro');
    this.button.setAttribute('aria-haspopup', 'dialog');
    this.button.hidden = true;

    this.agentSelect = h('select', { class: 'maestro-select', title: tr('Agent'), attrs: { 'aria-label': tr('Agent') } });
    this.agentSelect.addEventListener('change', () => void this.selectAgent(this.agentSelect.value));
    this.sessionSelect = h('select', { class: 'maestro-select', title: tr('Conversation'), attrs: { 'aria-label': tr('Conversation') } });
    this.sessionSelect.addEventListener('change', () => void this.selectSession(this.sessionSelect.value));
    const newSession = h('button', { class: 'maestro-btn', type: 'button', text: tr('New conversation'), on: { click: () => void this.newSession() } });

    this.status = h('div', { class: 'maestro-status', role: 'status', attrs: { 'aria-live': 'polite' } });
    this.messages = h('div', { class: 'maestro-messages', role: 'log', attrs: { 'aria-live': 'polite' } });
    this.chips = h('div', { class: 'maestro-chips' });

    this.composer = h('textarea', {
      class: 'maestro-input',
      attrs: { rows: 2, placeholder: tr('Message the agent'), 'aria-label': tr('Message the agent') },
    });
    this.composer.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        void this.sendComposer();
      }
    });
    this.fileInput = h('input', { class: 'maestro-file', attrs: { type: 'file', multiple: true, 'aria-label': tr('Attach file') } });
    this.fileInput.addEventListener('change', () => void this.uploadFiles());
    const attachBtn = iconButton(ICONS.attach, tr('Attach file'), () => this.fileInput.click());
    this.sendBtn = h('button', { class: 'maestro-btn maestro-btn--primary', type: 'button', text: tr('Send'), on: { click: () => void this.sendComposer() } });
    this.retryBtn = h('button', { class: 'maestro-btn', type: 'button', text: tr('Try again'), hidden: true, on: { click: () => void this.retry() } });

    this.body = h(
      'div',
      { class: 'maestro-body' },
      h('div', { class: 'maestro-row' }, this.agentSelect, newSession),
      h('div', { class: 'maestro-row' }, this.sessionSelect),
      this.status,
      this.messages,
      this.chips,
      h('div', { class: 'maestro-composer' }, this.composer, h('div', { class: 'maestro-actions' }, attachBtn, this.sendBtn), this.fileInput),
      this.retryBtn,
    );

    const closeBtn = iconButton(ICONS.close, tr('Close dev-maestro chat'), () => this.close());
    const resize = h('div', { class: 'maestro-resize', title: tr('Drag to resize'), attrs: { 'aria-hidden': 'true' } });
    this.bindResize(resize);

    this.el = h(
      'aside',
      { class: 'maestro-drawer', hidden: true, role: 'dialog', attrs: { 'aria-label': tr('dev-maestro chat') } },
      resize,
      h(
        'header',
        { class: 'maestro-head' },
        h('strong', { class: 'maestro-title', text: tr('dev-maestro') }),
        h('span', { class: 'maestro-sub', text: tr('Agent chat') }),
        closeBtn,
      ),
      this.body,
    );
    ctx.root.append(this.el);
    this.applyWidth();
    void this.probe();
  }

  /** Checks once whether the Hub proxy is configured and responding (the button appears only then). */
  private async probe(): Promise<void> {
    if (this.probed) return;
    this.probed = true;
    try {
      const status = await this.client.status();
      this.button.hidden = status.chatDisabled;
    } catch {
      this.button.hidden = true;
    }
  }

  /** Called by the UI each frame: chat does not depend on the snapshot (the Hub is the source), only the session link. */
  render(): void {
    if (!this.open) return;
    this.renderExecutions();
  }

  toggle(): void {
    if (this.open) this.close();
    else this.openPanel();
  }

  openPanel(): void {
    this.open = true;
    this.el.hidden = false;
    this.button.classList.add('is-active');
    this.applyWidth();
    void this.refresh();
    this.composer.focus();
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.el.hidden = true;
    this.button.classList.remove('is-active');
    this.closeEvents?.();
    this.closeEvents = null;
  }

  private applyWidth(): void {
    this.el.style.setProperty('--maestro-width', `${this.width}px`);
  }

  private bindResize(handle: HTMLElement): void {
    handle.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      handle.setPointerCapture(ev.pointerId);
      const startX = ev.clientX;
      const startWidth = this.width;
      const move = (moveEv: PointerEvent) => {
        this.width = Math.min(MAESTRO_DRAWER_WIDTH_MAX, Math.max(MAESTRO_DRAWER_WIDTH_MIN, startWidth - (moveEv.clientX - startX)));
        this.applyWidth();
      };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        this.width = saveDrawerWidth(this.width, this.storage);
        this.applyWidth();
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
    });
  }

  private setStatus(text: string, kind: 'info' | 'error' = 'info'): void {
    setText(this.status, text);
    this.status.classList.toggle('is-error', kind === 'error');
    setHidden(this.status, !text);
  }

  private async refresh(): Promise<void> {
    this.loading = true;
    this.error = '';
    this.setStatus(tr('Loading…'));
    try {
      const status = await this.client.status();
      if (status.chatDisabled) {
        this.setStatus(tr('Chat is disabled in the Hub.'), 'error');
        return;
      }
      this.agents = await this.client.agents();
      this.button.hidden = false;
      if (!this.agents.length) {
        this.setStatus(tr('No agents are available in the Hub.'), 'error');
        return;
      }
      const saved = this.storage?.getItem(AGENT_KEY);
      const initial = this.agents.find((a) => a.id === saved)?.id ?? this.agents[0]!.id;
      this.fillAgents();
      await this.selectAgent(initial);
      this.openEvents();
    } catch (err) {
      this.setStatus(this.describe(err), 'error');
    } finally {
      this.loading = false;
    }
  }

  private fillAgents(): void {
    this.agentSelect.replaceChildren(...this.agents.map((a) => h('option', { text: a.displayName, attrs: { value: a.id } })));
    this.agentSelect.value = this.agentId;
  }

  private fillSessions(): void {
    this.sessionSelect.replaceChildren(
      ...this.sessions.map((s, index) => h('option', { text: s.title || tr('Conversation {0}', [index + 1]), attrs: { value: s.sessionId } })),
    );
    if (this.history.sessionId) this.sessionSelect.value = this.history.sessionId;
  }

  private async selectAgent(agentId: string): Promise<void> {
    if (!agentId) return;
    this.agentId = agentId;
    this.agentSelect.value = agentId;
    try {
      this.storage?.setItem(AGENT_KEY, agentId);
    } catch {
      // without localStorage: this session only
    }
    this.setStatus(tr('Loading conversations…'));
    this.streamText = '';
    this.pending = [];
    this.renderChips();
    try {
      this.sessions = await this.client.sessions(agentId);
      let sessionId = this.sessions[0]?.sessionId;
      if (!sessionId) {
        const created = await this.client.createSession(agentId);
        this.sessions = [created];
        sessionId = created.sessionId;
      }
      this.fillSessions();
      await this.selectSession(sessionId);
    } catch (err) {
      this.setStatus(this.describe(err), 'error');
    }
  }

  private async selectSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    this.setStatus(tr('Loading history…'));
    try {
      this.history = await this.client.history(this.agentId, sessionId);
      this.busy = this.history.busy;
      this.sessionSelect.value = this.history.sessionId;
      this.streamText = '';
      this.setStatus(this.busy ? tr('The agent is working…') : '');
      this.renderMessages();
    } catch (err) {
      this.setStatus(this.describe(err), 'error');
    }
  }

  private async newSession(): Promise<void> {
    if (!this.agentId) return;
    try {
      const created = await this.client.createSession(this.agentId);
      this.sessions = [created, ...this.sessions];
      this.fillSessions();
      await this.selectSession(created.sessionId);
    } catch (err) {
      this.setStatus(this.describe(err), 'error');
    }
  }

  private openEvents(): void {
    if (this.closeEvents) return;
    this.closeEvents = this.client.openEvents((evt: MaestroStreamEvent) => {
      if (!this.open) return;
      const next = applyChatStreamEvent(this.history, this.agentId, evt);
      if (evt.event === 'chat.busy' && next.busy !== this.busy) {
        this.busy = next.busy;
        if (!this.routing) this.setStatus(this.busy ? tr('The agent is working…') : '');
      }
      if (next !== this.history) {
        this.history = next;
        this.renderMessages();
      }
    });
  }

  private renderMessages(): void {
    const rows: HTMLElement[] = [];
    for (const message of this.history.messages) {
      if (message.timelineEvent && !message.content.trim()) continue;
      rows.push(this.messageEl(message));
    }
    if (this.streamText) {
      rows.push(h('div', { class: 'maestro-msg maestro-msg--agent is-stream', text: this.streamText }));
    }
    if (!rows.length) rows.push(h('div', { class: 'maestro-empty', text: tr('No messages in this conversation.') }));
    rows.push(this.executionsEl());
    this.messages.replaceChildren(...rows);
    this.messages.scrollTop = this.messages.scrollHeight;
  }

  private renderExecutions(): void {
    const el = this.messages.querySelector('.maestro-executions');
    if (!el) return;
    el.replaceWith(this.executionsEl());
  }

  private messageEl(message: MaestroMessage): HTMLElement {
    const bubble = h('div', { class: `maestro-msg maestro-msg--${message.role === 'user' ? 'user' : 'agent'}` });
    if (message.content) bubble.append(h('div', { class: 'maestro-text', text: message.content }));
    for (const attachment of message.attachments) {
      bubble.append(h('span', { class: 'maestro-attachment', text: attachment.name, title: attachment.name }));
    }
    const failed = message.state === 'failed' || message.deliveryStatus === 'failed';
    if (failed) bubble.append(h('span', { class: 'maestro-failed', text: tr('Failed') }));
    if (message.plan) bubble.append(this.planEl(message));
    return bubble;
  }

  private planEl(message: MaestroMessage): HTMLElement {
    const plan = message.plan!;
    const wrap = h('div', { class: 'maestro-plan' });
    wrap.append(h('strong', { text: plan.summary || tr('Plan v{0}', [plan.version]) }));
    if (plan.steps.length) wrap.append(h('ol', { class: 'maestro-steps' }, ...plan.steps.map((step) => h('li', { text: step }))));
    const actions = h('div', { class: 'maestro-actions' });
    if (isPlanApprovable(plan)) {
      actions.append(
        h('button', { class: 'maestro-btn maestro-btn--primary', type: 'button', text: tr('Approve and execute'), on: { click: () => void this.approvePlan(message) } }),
        h('button', { class: 'maestro-btn', type: 'button', text: tr('Adjust'), on: { click: () => this.adjustPlan() } }),
      );
    } else if (plan.approvalStatus) {
      actions.append(h('span', { class: 'maestro-plan-status', text: plan.approvalStatus }));
    }
    if (plan.planFileUrl || plan.planFileName) {
      actions.append(h('button', { class: 'maestro-link', type: 'button', text: tr('View plan'), on: { click: () => void this.showPlan(plan.planFileUrl ?? plan.planFileName ?? '') } }));
    }
    wrap.append(actions);
    if (this.planContent && (plan.planFileUrl ?? plan.planFileName) === this.planContent.path) {
      wrap.append(h('pre', { class: 'maestro-plan-content', text: this.planContent.text }));
    }
    return wrap;
  }

  private executionsEl(): HTMLElement {
    const wrap = h('div', { class: 'maestro-executions' });
    const links = correlateExecutorSessions(extractExecutorSessions(this.history.messages), this.providerAgents());
    for (const execution of this.history.executions) {
      const line = h('div', { class: 'maestro-execution' });
      const label = execution.title ?? execution.taskId;
      const state = execution.panelStatus ?? execution.status ?? '';
      const progress = typeof execution.progress === 'number' ? ` ${execution.progress}%` : '';
      line.append(h('span', { class: 'maestro-execution-text', text: `${label} · ${state}${progress}` }));
      const agentId = links.get(execution.taskId);
      if (agentId) {
        line.append(
          h('button', {
            class: 'maestro-link',
            type: 'button',
            text: tr('View live session'),
            on: { click: () => this.ctx.select({ type: 'agent', id: agentId }, { focus: true }) },
          }),
        );
      } else {
        line.append(h('span', { class: 'maestro-no-link', text: tr('Live session unavailable') }));
      }
      wrap.append(line);
    }
    return wrap;
  }

  private providerAgents(): ProviderAgentRef[] {
    const agents = this.ctx.store.snapshot?.agents ?? [];
    return agents
      .filter((a) => a.kind === 'main' && !!a.sessionId)
      .map((a) => ({ id: a.id, provider: a.provider, sessionId: a.sessionId! }));
  }

  private async approvePlan(message: MaestroMessage): Promise<void> {
    if (!message.plan || this.sending) return;
    await this.dispatch({ message: '', mode: 'execute_plan', executePlanMessageId: message.rowId }, tr('Approving plan…'));
  }

  private adjustPlan(): void {
    this.composer.value = tr('Plan adjustments: ');
    this.nextMode = 'plan';
    this.composer.focus();
  }

  private async showPlan(path: string): Promise<void> {
    if (!path) return;
    try {
      const text = await this.client.planContent(this.agentId, path);
      this.planContent = { path, text };
      this.renderMessages();
    } catch (err) {
      this.setStatus(this.describe(err), 'error');
    }
  }

  private async sendComposer(): Promise<void> {
    const text = this.composer.value.trim();
    if (!text || this.sending || !this.agentId) return;
    const body: MaestroSendBody = { message: this.composer.value, sessionId: this.history.sessionId, mode: this.nextMode };
    if (this.pending.length) body.attachmentIds = this.pending.map((a) => a.id);
    this.composer.value = '';
    this.nextMode = 'agent';
    await this.dispatch(body, this.routingLabel(body.mode));
  }

  private routingLabel(mode: MaestroSendBody['mode']): string {
    if (mode === 'execute_plan') return tr('Preparing execution…');
    if (mode === 'plan') return tr('Preparando plano…');
    return tr('Enviando…');
  }

  private async dispatch(body: MaestroSendBody, label: string): Promise<void> {
    this.sending = true;
    this.error = '';
    this.routing = label;
    this.streamText = '';
    this.retryBtn.hidden = true;
    this.setStatus(label);
    this.sendBtn.disabled = true;
    this.lastSend = { agentId: this.agentId, body };
    try {
      await this.client.send(this.agentId, body, (evt) => this.onSendEvent(evt));
      this.pending = [];
      this.renderChips();
      await this.selectSession(this.history.sessionId);
    } catch (err) {
      this.error = this.describe(err);
      this.setStatus(this.error, 'error');
      this.retryBtn.hidden = false;
    } finally {
      this.sending = false;
      this.routing = '';
      this.streamText = '';
      this.sendBtn.disabled = false;
      this.renderMessages();
    }
  }

  private onSendEvent(evt: MaestroStreamEvent): void {
    if (evt.event === 'routing') {
      const label = (evt.data as { label?: unknown } | null)?.label;
      if (typeof label === 'string') this.setStatus(label);
      return;
    }
    if (evt.event === 'delta') {
      const text = (evt.data as { text?: unknown } | null)?.text;
      if (typeof text === 'string') {
        this.streamText += text;
        this.renderMessages();
      }
    }
  }

  private async retry(): Promise<void> {
    if (!this.lastSend || this.sending) return;
    const { agentId, body } = this.lastSend;
    if (agentId !== this.agentId) await this.selectAgent(agentId);
    await this.dispatch(body, this.routingLabel(body.mode));
  }

  private async uploadFiles(): Promise<void> {
    const files = [...(this.fileInput.files ?? [])];
    this.fileInput.value = '';
    if (!files.length || !this.agentId) return;
    this.setStatus(tr('Uploading…'));
    try {
      const uploaded = await this.client.upload(this.agentId, files, this.history.sessionId);
      this.pending = [...this.pending, ...uploaded];
      this.renderChips();
      this.setStatus('');
    } catch (err) {
      this.setStatus(this.describe(err), 'error');
    }
  }

  private renderChips(): void {
    this.chips.replaceChildren(
      ...this.pending.map((a) =>
        h(
          'span',
          { class: 'maestro-chip' },
          h('span', { text: a.name }),
          h('button', { class: 'maestro-chip-x', type: 'button', text: '×', attrs: { 'aria-label': tr('Remover {0}', [a.name]) }, on: { click: () => this.removeChip(a.id) } }),
        ),
      ),
    );
    setHidden(this.chips, !this.pending.length);
  }

  private removeChip(id: string): void {
    this.pending = this.pending.filter((a) => a.id !== id);
    this.renderChips();
  }

  private describe(err: unknown): string {
    if (err instanceof Error) return err.message;
    return tr('Could not reach the dev-maestro Hub.');
  }
}

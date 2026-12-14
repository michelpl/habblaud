// dev-maestro chat dentro do Habblaud, numa gaveta lateral isolada: não substitui nem reescreve o escritório, o
// terminal ou o monitoramento. O Hub é a fonte de verdade (histórico, ordem, planos, anexos, estado ocupado); este
// componente só apresenta e envia pedidos pelo proxy /api/maestro/*. A sessão ao vivo do Habblaud é ligada à tarefa
// ativa apenas por um identificador exato publicado pelo orquestrador (Fase 3).
import { intlLocale, tr } from '../../../../shared/i18n';
import { MaestroClient, MaestroError, type MaestroSendBody, type MaestroUploaded } from '../../net/maestro';
import type { UiComponent, UiContext } from '../context';
import { h, iconButton, setHidden, setText } from '../dom';
import { ICONS } from '../icons';
import { safeLocalStorage } from '../prefs';
import {
  applyChatStreamEvent,
  applyFirstMessageTitle,
  correlateExecutorSessions,
  hidesContentForPlan,
  isPendingEchoed,
  lastChatRowId,
  mergeSessionTitles,
  pendingInsertIndex,
  planPathForFetch,
  extractExecutorSessions,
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
import {
  buildChatBlocks,
  formatDuration,
  planCardState,
  runningElapsed,
  taskStates,
  type ChatBlock,
  type FeedItem,
  type PlanCardState,
  type TaskState,
} from './feed';
import type { FileLinkContext } from './file-links';
import { renderInline, renderMarkdown } from './markdown';
import './maestro.css';

const AGENT_KEY = 'habblaud.maestro.agent';
const ACTIVE_POLL_MS = 5000;
const emptyHistory = (): MaestroHistory => ({ sessionId: '', busy: false, messages: [], executions: [] });
/** Placeholder row for the optimistic user message inside the ordered rows (rendered by pendingEl). */
const PENDING_MARKER: MaestroMessage = {
  rowId: -1,
  messageId: '__pending__',
  role: 'user',
  content: '',
  createdAt: 0,
  state: 'pending',
  attachments: [],
  timelineEvent: false,
};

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
  /** Optimistic user message: the Hub only persists it on the server, so the drawer shows it right away. */
  private pendingMessage: { text: string; attachments: MaestroUploaded[]; failed: boolean; afterRowId: number; sentAt: number } | null = null;
  private lastSend: { agentId: string; body: MaestroSendBody } | null = null;
  private closeEvents: (() => void) | null = null;
  private streamText = '';
  private streamTools: string[] = [];
  private nextMode: MaestroSendBody['mode'] = 'agent';
  private planContent: { path: string; text: string } | null = null;
  private probed = false;
  // Open/closed state of collapsible blocks, kept across re-renders of the same session (SSE, polling, frame updates
  // rebuild the DOM) and reset only when another session is selected.
  private readonly openTechKeys = new Set<string>();
  /** Active tasks + their live-session links when the log was last built (the frame loop rebuilds only on change). */
  private activitySignature = '[]';
  private states: Map<string, TaskState> = new Map();
  /** Next render jumps to the bottom (session switch, own send); otherwise the reader's scroll position is kept. */
  private scrollReset = true;
  private reloading = false;
  private lastReload = 0;

  private readonly body: HTMLElement;
  private readonly agentSelect: HTMLSelectElement;
  private readonly tabs: HTMLElement;
  private readonly status: HTMLElement;
  private readonly messages: HTMLElement;
  private readonly composer: HTMLTextAreaElement;
  private readonly fileInput: HTMLInputElement;
  private readonly chips: HTMLElement;
  private readonly sendBtn: HTMLButtonElement;
  private readonly retryBtn: HTMLButtonElement;

  constructor(private readonly ctx: UiContext) {
    this.client = new MaestroClient();
    this.button = iconButton(ICONS.feed, tr('Chat do dev-maestro'), () => this.toggle(), 'ui-btn-maestro');
    this.button.setAttribute('aria-haspopup', 'dialog');
    this.button.hidden = true;

    this.agentSelect = h('select', { class: 'maestro-select', title: tr('Agente'), attrs: { 'aria-label': tr('Agente') } });
    this.agentSelect.addEventListener('change', () => void this.selectAgent(this.agentSelect.value));
    this.tabs = h('div', { class: 'maestro-tabs', role: 'tablist', attrs: { 'aria-label': tr('Conversas') } });
    this.tabs.addEventListener(
      'wheel',
      (ev) => {
        // Vertical wheel scrolls the tab strip sideways (the strip has no vertical overflow).
        if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;
        this.tabs.scrollLeft += ev.deltaY;
        ev.preventDefault();
      },
      { passive: false },
    );
    const newSession = h('button', {
      class: 'maestro-tab-add',
      type: 'button',
      text: '+',
      title: tr('Nova conversa'),
      attrs: { 'aria-label': tr('Nova conversa') },
      on: { click: () => void this.newSession() },
    });

    this.status = h('div', { class: 'maestro-status', role: 'status', attrs: { 'aria-live': 'polite' } });
    this.messages = h('div', { class: 'maestro-messages', role: 'log', attrs: { 'aria-live': 'polite' } });
    this.chips = h('div', { class: 'maestro-chips' });

    this.composer = h('textarea', {
      class: 'maestro-input',
      attrs: { rows: 2, placeholder: tr('Mensagem para o agente'), 'aria-label': tr('Mensagem para o agente') },
    });
    this.composer.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        void this.sendComposer();
      }
    });
    this.fileInput = h('input', { class: 'maestro-file', attrs: { type: 'file', multiple: true, 'aria-label': tr('Anexar arquivo') } });
    this.fileInput.addEventListener('change', () => void this.uploadFiles());
    const attachBtn = iconButton(ICONS.attach, tr('Anexar arquivo'), () => this.fileInput.click());
    this.sendBtn = h('button', { class: 'maestro-btn maestro-btn--primary', type: 'button', text: tr('Enviar'), on: { click: () => void this.sendComposer() } });
    this.retryBtn = h('button', { class: 'maestro-btn', type: 'button', text: tr('Tentar de novo'), hidden: true, on: { click: () => void this.retry() } });

    this.body = h(
      'div',
      { class: 'maestro-body' },
      h('div', { class: 'maestro-row' }, this.agentSelect),
      h('div', { class: 'maestro-sessions' }, this.tabs, newSession),
      this.status,
      this.messages,
      this.chips,
      h('div', { class: 'maestro-composer' }, this.composer, h('div', { class: 'maestro-actions' }, attachBtn, this.sendBtn), this.fileInput),
      this.retryBtn,
    );

    const closeBtn = iconButton(ICONS.close, tr('Fechar chat do dev-maestro'), () => this.close());
    const resize = h('div', { class: 'maestro-resize', title: tr('Arraste para redimensionar'), attrs: { 'aria-hidden': 'true' } });
    this.bindResize(resize);

    this.el = h(
      'aside',
      { class: 'maestro-drawer', hidden: true, role: 'dialog', attrs: { 'aria-label': tr('Chat do dev-maestro') } },
      resize,
      h(
        'header',
        { class: 'maestro-head' },
        h('strong', { class: 'maestro-title', text: tr('dev-maestro') }),
        h('span', { class: 'maestro-sub', text: tr('chat dos agentes') }),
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
    const now = Date.now();
    for (const el of this.messages.querySelectorAll<HTMLElement>('[data-started-at]')) {
      const text = runningElapsed(Number(el.dataset.startedAt), now);
      if (el.textContent !== text) el.textContent = text;
    }
    if (this.activityKey() !== this.activitySignature) this.renderMessages();
    // While a task of this session is queued/running, poll the history so its state (and the indicator) never goes stale.
    if (this.activitySignature !== '[]' && now - this.lastReload > ACTIVE_POLL_MS) void this.reloadHistory();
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
    this.setStatus(tr('Carregando…'));
    try {
      const status = await this.client.status();
      if (status.chatDisabled) {
        this.setStatus(tr('Chat desligado no Hub.'), 'error');
        return;
      }
      this.agents = await this.client.agents();
      this.button.hidden = false;
      if (!this.agents.length) {
        this.setStatus(tr('Nenhum agente disponível no Hub.'), 'error');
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
    this.tabs.replaceChildren(
      ...this.sessions.map((session, index) => {
        const title = session.title || tr('Conversa {0}', [index + 1]);
        const active = session.sessionId === this.history.sessionId;
        return h('button', {
          class: `maestro-tab${active ? ' is-active' : ''}`,
          type: 'button',
          role: 'tab',
          text: title,
          title,
          attrs: { 'aria-selected': active ? 'true' : 'false', 'data-session-id': session.sessionId },
          on: { click: () => void this.selectSession(session.sessionId) },
        });
      }),
    );
    const selected = this.tabs.querySelector<HTMLElement>('.maestro-tab.is-active');
    selected?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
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
    this.setStatus(tr('Carregando conversas…'));
    this.streamText = '';
    this.streamTools = [];
    this.pending = [];
    this.pendingMessage = null;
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
    if (sessionId !== this.history.sessionId) {
      this.openTechKeys.clear();
      this.scrollReset = true;
    }
    this.setStatus(tr('Carregando histórico…'));
    try {
      this.history = await this.client.history(this.agentId, sessionId);
      this.busy = this.history.busy;
      this.streamText = '';
      this.streamTools = [];
      this.fillSessions();
      this.setStatus(this.busy ? tr('O agente está trabalhando…') : '');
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

  /** Quiet history refresh (no status text): keeps executions/task states current after a run ends. */
  private async reloadHistory(): Promise<void> {
    if (this.sending || this.reloading || !this.history.sessionId || !this.agentId) return;
    this.reloading = true;
    const sessionId = this.history.sessionId;
    try {
      const fresh = await this.client.history(this.agentId, sessionId);
      if (this.history.sessionId !== sessionId || this.sending) return;
      this.history = fresh;
      this.busy = fresh.busy;
      this.renderMessages();
    } catch {
      // transient: the next poll or SSE event retries
    } finally {
      this.reloading = false;
      this.lastReload = Date.now();
    }
  }

  private openEvents(): void {
    if (this.closeEvents) return;
    this.closeEvents = this.client.openEvents((evt: MaestroStreamEvent) => {
      if (!this.open) return;
      const next = applyChatStreamEvent(this.history, this.agentId, evt);
      if (evt.event === 'chat.busy' && next.busy !== this.busy) {
        this.busy = next.busy;
        if (!this.routing) this.setStatus(this.busy ? tr('O agente está trabalhando…') : '');
        if (!this.busy) {
          void this.reloadHistory();
          // The Hub persists the final reply right after the busy flag drops: re-read twice so it never waits for the next event.
          for (const delay of [1500, 5000]) window.setTimeout(() => void this.reloadHistory(), delay);
        }
      }
      if (next !== this.history) {
        this.history = next;
        this.renderMessages();
      }
    });
  }

  private renderMessages(): void {
    const box = this.messages;
    const stick = this.scrollReset || box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    const prevTop = box.scrollTop;
    const rows: HTMLElement[] = [];
    const links = this.sessionLinks();
    const messages = this.history.messages;
    const pending = this.pendingMessage;
    if (pending && !pending.failed && isPendingEchoed(messages, pending.afterRowId, pending.text)) this.pendingMessage = null;
    // The optimistic message sits where it was sent: timeline lines of its task (newer rows) render below it.
    const ordered: MaestroMessage[] = [...messages];
    if (this.pendingMessage) {
      const at = pendingInsertIndex(messages, this.pendingMessage.afterRowId, this.pendingMessage.sentAt);
      ordered.splice(at, 0, PENDING_MARKER);
    }
    this.states = taskStates(this.history);
    const blocks = buildChatBlocks(ordered, { states: this.states, executions: this.history.executions });
    for (const block of blocks) rows.push(this.blockEl(block, links));
    if (this.streamTools.length) {
      const feed = h('div', { class: 'maestro-feed is-stream' });
      this.streamTools.forEach((summary, i) => {
        const running = this.sending && i === this.streamTools.length - 1;
        feed.append(
          this.stepEl({ kind: 'step', key: 'stream:' + i, itemId: 'stream-' + i, stepKind: 'other', label: summary, state: running ? 'running' : 'ran', startedAt: 0 }, true),
        );
      });
      rows.push(feed);
    }
    if (this.streamText) {
      const bubble = h('div', { class: 'maestro-msg maestro-msg--agent is-stream' });
      bubble.append(renderMarkdown(this.streamText, this.fileLinks()));
      rows.push(bubble);
    }
    if (!rows.length) rows.push(h('div', { class: 'maestro-empty', text: tr('Sem mensagens nesta conversa.') }));
    this.activitySignature = this.activityKey(links);
    box.replaceChildren(...rows);
    box.scrollTop = stick ? box.scrollHeight : prevTop;
    this.scrollReset = false;
  }

  /** Active (queued/running) tasks and their live-session links: the only execution state the chat shows outside the turns. */
  private activityKey(links: ReadonlyMap<string, string> = this.sessionLinks()): string {
    const active = this.history.executions.filter((e) => {
      const state = this.states.get(e.taskId);
      return state === 'queued' || state === 'running';
    });
    return JSON.stringify(active.map((e) => [e.taskId, this.states.get(e.taskId), links.get(e.taskId) ?? '']));
  }

  private blockEl(block: ChatBlock, links: ReadonlyMap<string, string>): HTMLElement {
    if (block.type === 'message') return block.message === PENDING_MARKER ? this.pendingEl() : this.messageEl(block.message);
    if (block.type === 'activity') return this.activityEl(block, links);
    const feed = h('div', { class: 'maestro-feed', attrs: { 'data-task-id': block.taskId } });
    for (const item of block.items) feed.append(this.feedItemEl(item));
    return feed;
  }

  private feedItemEl(item: FeedItem): HTMLElement {
    switch (item.kind) {
      case 'step':
        return this.stepEl(item);
      case 'narration': {
        const el = h('div', { class: 'maestro-narration' });
        el.append(renderMarkdown(item.text, this.fileLinks()));
        return el;
      }
      case 'thought': {
        const label = item.durationMs !== undefined && item.durationMs >= 1000 ? tr('Pensou por {0}', [formatDuration(item.durationMs)]) : tr('Pensou brevemente');
        if (!item.text) return h('div', { class: 'maestro-thought', text: label });
        const details = h('details', { class: 'maestro-thought' });
        this.keepOpen(details, item.key);
        details.append(h('summary', { class: 'maestro-step-line', text: label }), h('div', { class: 'maestro-thought-text', text: item.text }));
        return details;
      }
      case 'outcome': {
        const text = item.state === 'cancelled' ? tr('Cancelado') : item.reason ? tr('Falhou: {0}', [item.reason]) : tr('Falhou');
        const cls = 'maestro-outcome is-' + item.state;
        if (!item.detail) return h('div', { class: cls, text, attrs: { 'data-state': item.state } });
        const details = h('details', { class: cls, attrs: { 'data-state': item.state } });
        this.keepOpen(details, item.key);
        details.append(h('summary', { class: 'maestro-step-line', text }), h('pre', { class: 'maestro-step-body', text: item.detail }));
        return details;
      }
      case 'notice':
        return h('div', { class: 'maestro-notice', text: item.text });
    }
  }

  /** Cursor-style step line: "Running X" (shimmer) becomes "Ran X" or "Failed X" in place; click shows command/output. */
  private stepEl(step: Extract<FeedItem, { kind: 'step' }>, verbatim = false): HTMLElement {
    const details = h('details', {
      class: 'maestro-step is-' + step.state,
      attrs: { 'data-state': step.state, 'data-item-id': step.itemId, 'data-kind': step.stepKind },
    });
    this.keepOpen(details, step.key);
    const summary = h('summary', { class: 'maestro-step-line' });
    if (step.state === 'failed') summary.append(h('span', { class: 'maestro-step-mark', text: '✕', attrs: { 'aria-hidden': 'true' } }));
    summary.append(h('span', { class: 'maestro-step-text' + (step.state === 'running' ? ' maestro-shimmer' : ''), text: this.stepLabel(step, verbatim) }));
    if (step.state === 'running' && step.startedAt) {
      summary.append(h('span', { class: 'maestro-step-elapsed', text: runningElapsed(step.startedAt, Date.now()), attrs: { 'data-started-at': String(step.startedAt) } }));
    }
    details.append(summary);
    const error = step.error === 'interrupted' ? tr('interrompido') : step.error;
    const body = [step.command ? '$ ' + step.command : '', step.output ?? '', error ? tr('Erro: {0}', [error]) : ''].filter(Boolean).join('\n\n');
    details.append(h('pre', { class: 'maestro-step-body', text: body || step.label }));
    return details;
  }

  private stepLabel(step: Extract<FeedItem, { kind: 'step' }>, verbatim: boolean): string {
    if (step.state === 'failed') return tr('Falhou: {0}', [step.label]);
    if (verbatim) return step.label;
    const running = step.state === 'running';
    const x = [step.label];
    switch (step.stepKind) {
      case 'read':
        return running ? tr('Lendo {0}', x) : tr('Leu {0}', x);
      case 'search':
        return running ? tr('Explorando {0}', x) : tr('Explorou {0}', x);
      case 'edit':
        return running ? tr('Editando {0}', x) : tr('Editou {0}', x);
      case 'create':
        return running ? tr('Criando {0}', x) : tr('Criou {0}', x);
      case 'run':
        return running ? tr('Executando {0}', x) : tr('Executou {0}', x);
      case 'web':
        return running ? tr('Pesquisando {0}', x) : tr('Pesquisou {0}', x);
      default:
        return running ? tr('Processando {0}', x) : tr('Processou {0}', x);
    }
  }

  /** Compact live indicator, shown only while the task is queued or running (no box once nothing is active). */
  private activityEl(block: Extract<ChatBlock, { type: 'activity' }>, links: ReadonlyMap<string, string>): HTMLElement {
    const el = h('div', { class: 'maestro-activity', attrs: { 'data-task-id': block.taskId, 'data-state': block.state } });
    const text = block.state === 'queued' ? tr('Na fila…') : block.label ? tr('Trabalhando: {0}', [block.label]) : tr('Trabalhando…');
    el.append(h('span', { class: 'maestro-activity-text maestro-shimmer', text }));
    if (block.state === 'running' && block.startedAt) {
      el.append(h('span', { class: 'maestro-step-elapsed', text: runningElapsed(block.startedAt, Date.now()), attrs: { 'data-started-at': String(block.startedAt) } }));
    }
    const agentId = links.get(block.taskId);
    if (agentId) el.append(this.liveLink(agentId));
    return el;
  }

  /** Restores the user's open state for a collapsible block and keeps it updated when they toggle it. */
  private keepOpen(details: HTMLElement, key: string): void {
    const el = details as HTMLDetailsElement;
    el.dataset.openKey = key;
    if (this.openTechKeys.has(key)) el.open = true;
    el.addEventListener('toggle', () => {
      if (el.open) this.openTechKeys.add(key);
      else this.openTechKeys.delete(key);
    });
  }

  private sessionLinks(): Map<string, string> {
    return correlateExecutorSessions(extractExecutorSessions(this.history.messages), this.providerAgents());
  }

  /** Context to turn project file paths in agent text into download links; undefined without a known project root. */
  private fileLinks(): FileLinkContext | undefined {
    const agent = this.agents.find((a) => a.id === this.agentId);
    const roots = [agent?.projectRoot, agent?.workingDirectory].filter((r): r is string => !!r);
    if (!this.agentId) return undefined;
    return { agentId: this.agentId, roots, base: this.client.base, origin: window.location.origin };
  }

  private agentLabel(): string {
    return this.agents.find((agent) => agent.id === this.agentId)?.displayName ?? tr('Agente');
  }

  private clock(createdAt: number): string {
    if (!createdAt) return '';
    return new Intl.DateTimeFormat(intlLocale(), { hour: '2-digit', minute: '2-digit' }).format(new Date(createdAt));
  }

  private metaEl(sender: string, createdAt: number): HTMLElement {
    return h(
      'div',
      { class: 'maestro-meta' },
      h('span', { class: 'maestro-sender', text: sender }),
      createdAt ? h('time', { class: 'maestro-time', text: this.clock(createdAt) }) : null,
    );
  }

  private messageEl(message: MaestroMessage): HTMLElement {
    const user = message.role === 'user';
    const wrap = h('div', { class: `maestro-turn maestro-turn--${user ? 'user' : 'agent'}` });
    wrap.append(this.metaEl(user ? tr('Você') : this.agentLabel(), message.createdAt));
    const bubble = h('div', { class: `maestro-msg maestro-msg--${user ? 'user' : 'agent'}` });
    if (message.content && !hidesContentForPlan(message)) {
      if (user) bubble.append(h('div', { class: 'maestro-text', text: message.content }));
      else bubble.append(renderMarkdown(message.content, this.fileLinks()));
    }
    for (const attachment of message.attachments) {
      bubble.append(h('span', { class: 'maestro-attachment', text: attachment.name, title: attachment.name }));
    }
    const failed = message.state === 'failed' || message.deliveryStatus === 'failed';
    if (failed) bubble.append(h('span', { class: 'maestro-failed', text: tr('Falhou') }));
    if (message.plan) bubble.append(this.planEl(message));
    wrap.append(bubble);
    return wrap;
  }

  private pendingEl(): HTMLElement {
    const pending = this.pendingMessage!;
    const wrap = h('div', { class: 'maestro-turn maestro-turn--user' });
    wrap.append(this.metaEl(tr('Você'), Date.now()));
    const bubble = h('div', { class: `maestro-msg maestro-msg--user${pending.failed ? ' is-failed' : ' is-pending'}` });
    bubble.append(h('div', { class: 'maestro-text', text: pending.text }));
    for (const attachment of pending.attachments) {
      bubble.append(h('span', { class: 'maestro-attachment', text: attachment.name, title: attachment.name }));
    }
    if (pending.failed) bubble.append(h('span', { class: 'maestro-failed', text: tr('Não enviada') }));
    wrap.append(bubble);
    return wrap;
  }

  private liveLink(agentId: string): HTMLElement {
    return h('button', {
      class: 'maestro-link',
      type: 'button',
      text: tr('Ver sessão ao vivo'),
      on: { click: () => this.ctx.select({ type: 'agent', id: agentId }, { focus: true }) },
    });
  }

  private planEl(message: MaestroMessage): HTMLElement {
    const plan = message.plan!;
    const wrap = h('div', { class: 'maestro-plan', attrs: { 'data-plan-id': plan.planId ?? '' } });
    // The summary is markdown from the planner; the plan file line is dropped (the "Ver plano" button opens the file).
    const summary = plan.summary.replace(/\s*Plan file:\s*\S+\s*$/i, '').trim();
    const title = h('div', { class: 'maestro-plan-title' });
    if (summary) title.append(renderMarkdown(summary));
    else title.append(h('strong', { text: tr('Plano v{0}', [plan.version]) }));
    wrap.append(title);
    if (plan.steps.length) wrap.append(h('ol', { class: 'maestro-steps' }, ...plan.steps.map((step) => h('li', {}, ...renderInline(step, this.fileLinks())))));
    const actions = h('div', { class: 'maestro-actions' });
    const executionState = plan.executionTaskId ? this.states.get(plan.executionTaskId) : undefined;
    const state = planCardState(plan, message.taskId ? this.states.get(message.taskId) : undefined, executionState);
    wrap.dataset.planState = state;
    if (state === 'approvable') {
      actions.append(
        h('button', { class: 'maestro-btn maestro-btn--primary', type: 'button', text: tr('Aprovar e executar'), on: { click: () => void this.approvePlan(message) } }),
        h('button', { class: 'maestro-btn', type: 'button', text: tr('Ajustar'), on: { click: () => this.adjustPlan() } }),
      );
    } else {
      actions.append(h('span', { class: 'maestro-plan-status is-' + state, text: this.planStatusLabel(state) }));
    }
    const planPath = planPathForFetch(plan.planFileUrl ?? plan.planFileName ?? '');
    const showing = !!planPath && this.planContent?.path === planPath;
    if (planPath) {
      actions.append(
        h('button', {
          class: 'maestro-link maestro-plan-view',
          type: 'button',
          text: showing ? tr('Ocultar plano') : tr('Ver plano'),
          on: { click: () => void (showing ? this.hidePlan() : this.showPlan(planPath)) },
        }),
      );
    }
    wrap.append(actions);
    if (showing && this.planContent) {
      const content = h('div', { class: 'maestro-plan-content' });
      content.append(renderMarkdown(this.planContent.text));
      wrap.append(content);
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
    await this.dispatch({ message: '', mode: 'execute_plan', executePlanMessageId: message.rowId }, tr('Aprovando plano…'));
  }

  private adjustPlan(): void {
    this.composer.value = tr('Ajustes no plano: ');
    this.nextMode = 'plan';
    this.composer.focus();
  }

  private planStatusLabel(state: Exclude<PlanCardState, 'approvable'>): string {
    switch (state) {
      case 'approved':
        return tr('Aprovado');
      case 'executing':
        return tr('Executando');
      case 'done':
        return tr('Concluído');
      case 'failed':
        return tr('Falhou');
      case 'cancelled':
        return tr('Cancelado');
      case 'dismissed':
        return tr('Descartado');
    }
  }

  private hidePlan(): void {
    this.planContent = null;
    this.renderMessages();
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
    if ((!text && !this.pending.length) || this.sending || !this.agentId) return;
    const body: MaestroSendBody = { message: text, sessionId: this.history.sessionId, mode: this.nextMode };
    if (this.pending.length) body.attachmentIds = this.pending.map((a) => a.id);
    this.composer.value = '';
    if (text) {
      // The Hub names the session after its first message; mirror that now instead of waiting for a reload.
      this.sessions = applyFirstMessageTitle(this.sessions, this.history.sessionId, text);
      this.fillSessions();
    }
    this.nextMode = 'agent';
    await this.dispatch(body, this.routingLabel(body.mode));
  }

  private routingLabel(mode: MaestroSendBody['mode']): string {
    if (mode === 'execute_plan') return tr('Preparando execução…');
    if (mode === 'plan') return tr('Preparando plano…');
    return tr('Enviando…');
  }

  private async dispatch(body: MaestroSendBody, label: string): Promise<void> {
    this.sending = true;
    this.error = '';
    this.routing = label;
    this.streamText = '';
    this.streamTools = [];
    this.retryBtn.hidden = true;
    this.setStatus(label);
    this.sendBtn.disabled = true;
    this.lastSend = { agentId: this.agentId, body };
    this.scrollReset = true;
    const attachmentNames = this.pending.map((attachment) => attachment.name).join(', ');
    const preview = body.mode === 'execute_plan' ? tr('Executando plano…') : body.message || attachmentNames || tr('Anexo');
    this.pendingMessage = {
      text: preview,
      attachments: [...this.pending],
      failed: false,
      afterRowId: lastChatRowId(this.history.messages),
      sentAt: Date.now(),
    };
    this.renderMessages();
    try {
      await this.client.send(this.agentId, body, (evt) => this.onSendEvent(evt));
      this.pendingMessage = null;
      this.pending = [];
      this.renderChips();
      await this.refreshSessionTitles();
      await this.selectSession(this.history.sessionId);
    } catch (err) {
      this.error = this.describe(err);
      this.setStatus(this.error, 'error');
      this.retryBtn.hidden = false;
      if (this.pendingMessage) this.pendingMessage = { ...this.pendingMessage, failed: true };
    } finally {
      this.sending = false;
      this.routing = '';
      this.streamText = '';
      this.streamTools = [];
      this.sendBtn.disabled = false;
      this.renderMessages();
    }
  }

  /** Canonical titles from the Hub after a send (keeps the provisional title if the Hub still has the placeholder). */
  private async refreshSessionTitles(): Promise<void> {
    if (!this.agentId) return;
    try {
      const fresh = await this.client.sessions(this.agentId);
      if (fresh.length) this.sessions = mergeSessionTitles(fresh, this.sessions);
    } catch {
      // titles are cosmetic: keep the local list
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
      return;
    }
    if (evt.event === 'tool') {
      const summary = (evt.data as { summary?: unknown } | null)?.summary;
      if (typeof summary === 'string' && summary) {
        this.streamTools.push(summary);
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
    this.setStatus(tr('Anexando…'));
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
    return tr('Falha ao falar com o Hub do dev-maestro.');
  }
}

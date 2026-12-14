// Cliente do chat do dev-maestro no navegador: fala só com o próprio Habblaud (/api/maestro/*, server/maestro/proxy.ts),
// que repassa ao Hub. O Hub é a fonte de verdade: sessões, histórico, planos, anexos e estado ocupado vêm dele; os
// eventos de chat chegam pelo SSE do painel. Nada aqui lê transcript nem monta histórico local.
import type {
  MaestroAgent,
  MaestroHistory,
  MaestroSession,
  MaestroStreamEvent,
} from '../ui/maestro/maestro-model';
import { normalizeAgents, normalizeHistory, normalizeSessions } from '../ui/maestro/maestro-model';
import type { EventSourceLike } from './store';

export interface MaestroStatus {
  signedIn: boolean;
  chatDisabled: boolean;
}

export interface MaestroUploaded {
  id: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
}

/** Corpo de POST /agents/{id}/panel-chat/messages (os mesmos campos do painel do dev-maestro). */
export interface MaestroSendBody {
  message: string;
  sessionId?: string;
  owner?: string;
  mode?: 'agent' | 'plan' | 'execute' | 'ask' | 'confirm' | 'execute_plan';
  clientMessageId?: string;
  confirmMessageId?: number;
  executePlanMessageId?: number;
  attachmentIds?: string[];
  retryOfTaskId?: string;
}

export interface MaestroClientOptions {
  /** Base pública, sem barra no fim. Padrão: /api/maestro. */
  base?: string;
  fetch?: typeof fetch;
  eventSource?: (url: string) => EventSourceLike;
}

const SSE_EVENTS = ['chat.delta', 'chat.busy', 'heartbeat'] as const;

function parseEventBlock(block: string): MaestroStreamEvent | undefined {
  let event = 'message';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return undefined;
  try {
    return { event, data: JSON.parse(data.join('\n')) };
  } catch {
    return undefined;
  }
}

/** Lê um stream SSE (do POST de envio) e chama o handler a cada evento completo. */
export async function readSse(body: ReadableStream<Uint8Array> | null, onEvent: (evt: MaestroStreamEvent) => void): Promise<void> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let split = buffer.search(/\r?\n\r?\n/);
    while (split >= 0) {
      const block = buffer.slice(0, split);
      buffer = buffer.slice(split).replace(/^\r?\n\r?\n/, '');
      const evt = parseEventBlock(block);
      if (evt) onEvent(evt);
      split = buffer.search(/\r?\n\r?\n/);
    }
  }
  const tail = parseEventBlock(buffer);
  if (tail) onEvent(tail);
}

export class MaestroError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Hub error text (JSON `error`/`detail`/`title`, or the raw body) without leaking a whole HTML page. */
async function errorDetail(res: Response): Promise<string> {
  try {
    const body = await res.text();
    if (!body) return '';
    try {
      const parsed = JSON.parse(body) as { error?: unknown; detail?: unknown; title?: unknown };
      for (const value of [parsed.error, parsed.detail, parsed.title]) {
        if (typeof value === 'string' && value) return value;
      }
    } catch {
      return body.slice(0, 300);
    }
  } catch {
    // Body already consumed or interrupted: fall back to the status code.
  }
  return '';
}

export class MaestroClient {
  readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly open: (url: string) => EventSourceLike;

  constructor(options: MaestroClientOptions = {}) {
    this.base = (options.base ?? '/api/maestro').replace(/\/+$/, '');
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.open = options.eventSource ?? ((url) => new EventSource(url));
  }

  private url(path: string): string {
    return `${this.base}${path}`;
  }

  private async json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchFn(this.url(path), {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
      headers: { accept: 'application/json', ...(init?.headers ?? {}) },
    });
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const message = (body as { error?: unknown } | undefined)?.error;
      throw new MaestroError(typeof message === 'string' ? message : `maestro_${res.status}`, res.status);
    }
    return body as T;
  }

  async status(): Promise<MaestroStatus> {
    const body = await this.json<{ signedIn?: unknown; chatDisabled?: unknown }>('/v1/panel-chat/status');
    return { signedIn: body.signedIn === true, chatDisabled: body.chatDisabled === true };
  }

  async agents(): Promise<MaestroAgent[]> {
    return normalizeAgents(await this.json<unknown>('/v1/agents'));
  }

  async sessions(agentId: string): Promise<MaestroSession[]> {
    return normalizeSessions(await this.json<unknown>(`/v1/agents/${encodeURIComponent(agentId)}/panel-chat/sessions`));
  }

  async createSession(agentId: string): Promise<MaestroSession> {
    const body = await this.json<unknown>(`/v1/agents/${encodeURIComponent(agentId)}/panel-chat/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    return normalizeSessions([body])[0] ?? normalizeSessions(body)[0]!;
  }

  async history(agentId: string, sessionId?: string): Promise<MaestroHistory> {
    const query = new URLSearchParams({ limit: '200' });
    if (sessionId) query.set('sessionId', sessionId);
    return normalizeHistory(await this.json<unknown>(`/v1/agents/${encodeURIComponent(agentId)}/panel-chat/history?${query}`));
  }

  async planContent(agentId: string, path: string): Promise<string> {
    const res = await this.fetchFn(this.url(`/v1/agents/${encodeURIComponent(agentId)}/panel-chat/plan-content?path=${encodeURIComponent(path)}`), {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!res.ok) throw new MaestroError(`maestro_${res.status}`, res.status);
    return await res.text();
  }

  async upload(agentId: string, files: readonly File[], conversationId?: string): Promise<MaestroUploaded[]> {
    const form = new FormData();
    if (conversationId) form.append('conversationId', conversationId);
    for (const file of files) form.append('file', file, file.name);
    const body = await this.json<Array<{ id?: unknown; name?: unknown; mimeType?: unknown; sizeBytes?: unknown }>>(
      `/v1/panel-chat/agents/${encodeURIComponent(agentId)}/attachments`,
      { method: 'POST', body: form },
    );
    if (!Array.isArray(body)) return [];
    return body
      .filter((item): item is { id: string; name: string; mimeType?: string; sizeBytes?: number } => typeof item.id === 'string')
      .map((item) => ({ id: item.id, name: typeof item.name === 'string' ? item.name : item.id, mimeType: item.mimeType, sizeBytes: item.sizeBytes }));
  }

  /** Envia e acompanha a resposta do Hub (routing/delta/tool/done) pelo SSE da própria resposta. */
  async send(agentId: string, body: MaestroSendBody, onEvent: (evt: MaestroStreamEvent) => void, signal?: AbortSignal): Promise<void> {
    const res = await this.fetchFn(this.url(`/v1/agents/${encodeURIComponent(agentId)}/panel-chat/messages`), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ owner: 'michel', ...body }),
      signal,
    });
    if (!res.ok) {
      const message = await errorDetail(res);
      throw new MaestroError(message || `maestro_${res.status}`, res.status);
    }
    // The Hub streams its answer as SSE. A plain JSON/empty 200 (for example, the agent check writing a problem and
    // the endpoint returning empty) must not look like a successful send.
    if (!/text\/event-stream/i.test(res.headers.get('content-type') ?? '')) {
      const message = await errorDetail(res);
      throw new MaestroError(message || 'maestro_no_response', res.status);
    }
    let received = 0;
    await readSse(res.body, (evt) => {
      received += 1;
      onEvent(evt);
    });
    if (received === 0) throw new MaestroError('maestro_no_response', res.status);
  }

  /** SSE do painel: chat.delta/chat.busy de todos os agentes. Devolve a função que fecha. */
  openEvents(handler: (evt: MaestroStreamEvent) => void): () => void {
    const es = this.open(this.url('/v1/panel/events'));
    for (const name of SSE_EVENTS) {
      es.addEventListener(name, (ev) => {
        const data = (ev as MessageEvent).data;
        if (typeof data !== 'string') return;
        try {
          handler({ event: name, data: JSON.parse(data) });
        } catch {
          // Evento que não é JSON: ignora (o Hub manda só JSON).
        }
      });
    }
    return () => es.close();
  }
}

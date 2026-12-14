import { describe, expect, it } from 'vitest';
import { MaestroClient, MaestroError, readSse } from './maestro';
import type { EventSourceLike } from './store';

function sseBody(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('readSse', () => {
  it('emits events split across chunks and ignores comments', async () => {
    const events: { event: string; data: unknown }[] = [];
    await readSse(
      sseBody(': keep-alive\n\nevent: delta\ndata: {"te', 'xt":"a"}\n\nevent: done\ndata: {}\n\n'),
      (evt) => events.push(evt),
    );
    expect(events).toEqual([
      { event: 'delta', data: { text: 'a' } },
      { event: 'done', data: {} },
    ]);
  });

  it('handles a body without a trailing blank line', async () => {
    const events: { event: string; data: unknown }[] = [];
    await readSse(sseBody('data: {"a":1}'), (evt) => events.push(evt));
    expect(events).toEqual([{ event: 'message', data: { a: 1 } }]);
  });
});

describe('MaestroClient', () => {
  it('uses same-origin credentials and encodes ids', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new MaestroClient({
      fetch: async (input, init) => {
        calls.push({ url: String(input), init });
        return jsonResponse([]);
      },
    });
    await client.sessions('dev maestro');
    await client.status();
    expect(calls[0]!.url).toBe('/api/maestro/v1/agents/dev%20maestro/panel-chat/sessions');
    expect(calls[0]!.init?.credentials).toBe('same-origin');
    expect(calls[1]!.url).toBe('/api/maestro/v1/panel-chat/status');
  });

  it('posts messages and streams the response events', async () => {
    let sent: { url: string; body: unknown } | null = null;
    const client = new MaestroClient({
      fetch: async (input, init) => {
        sent = { url: String(input), body: JSON.parse(String(init?.body)) };
        return new Response(sseBody('event: routing\ndata: {"label":"pensando"}\n\nevent: delta\ndata: {"text":"oi"}\n\n'), {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
    });
    const events: string[] = [];
    await client.send('a', { message: 'pedido', sessionId: 's1', mode: 'plan' }, (evt) => events.push(evt.event));
    expect(sent!.url).toBe('/api/maestro/v1/agents/a/panel-chat/messages');
    expect(sent!.body).toMatchObject({ message: 'pedido', sessionId: 's1', mode: 'plan', owner: 'michel' });
    expect(events).toEqual(['routing', 'delta']);
  });

  it('throws MaestroError with the Hub message on failure', async () => {
    const client = new MaestroClient({ fetch: async () => jsonResponse({ error: 'hub_busy' }, 409) });
    await expect(client.send('a', { message: 'x' }, () => {})).rejects.toMatchObject({
      name: 'Error',
      message: 'hub_busy',
      status: 409,
    });
    await expect(client.send('a', { message: 'x' }, () => {})).rejects.toBeInstanceOf(MaestroError);
  });

  it('treats a non-SSE 200 as a failed send instead of a silent success', async () => {
    const empty = new MaestroClient({
      fetch: async () => new Response('', { status: 200, headers: { 'content-type': 'application/problem+json' } }),
    });
    await expect(empty.send('a', { message: 'x' }, () => {})).rejects.toMatchObject({
      message: 'maestro_no_response',
      status: 200,
    });

    const explained = new MaestroClient({
      fetch: async () => jsonResponse({ detail: 'Agent was not found.' }),
    });
    await expect(explained.send('a', { message: 'x' }, () => {})).rejects.toMatchObject({
      message: 'Agent was not found.',
      status: 200,
    });
  });

  it('rejects an SSE stream that ends without any event', async () => {
    const client = new MaestroClient({
      fetch: async () => new Response(sseBody(': keep-alive\n\n'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    });
    await expect(client.send('a', { message: 'x' }, () => {})).rejects.toBeInstanceOf(MaestroError);
  });

  it('uploads files as multipart with the conversation id', async () => {
    let form: FormData | null = null;
    const client = new MaestroClient({
      fetch: async (_input, init) => {
        form = init?.body as FormData;
        return jsonResponse([{ id: 'f1', name: 'a.txt', mimeType: 'text/plain', sizeBytes: 3 }, { name: 'sem id' }]);
      },
    });
    const files = [new File(['abc'], 'a.txt', { type: 'text/plain' })];
    const uploaded = await client.upload('a', files, 'conv-1');
    expect(form!.get('conversationId')).toBe('conv-1');
    expect((form!.get('file') as File).name).toBe('a.txt');
    expect(uploaded).toEqual([{ id: 'f1', name: 'a.txt', mimeType: 'text/plain', sizeBytes: 3 }]);
  });

  it('subscribes to chat SSE and closes the source', () => {
    const handlers = new Map<string, (ev: Event) => void>();
    let closed = false;
    const source: EventSourceLike = {
      readyState: 1,
      addEventListener: (type, listener) => void handlers.set(type, listener as (ev: Event) => void),
      close: () => void (closed = true),
    };
    const urls: string[] = [];
    const client = new MaestroClient({ eventSource: (url) => (urls.push(url), source) });
    const events: string[] = [];
    const stop = client.openEvents((evt) => events.push(`${evt.event}:${(evt.data as { busy?: boolean }).busy}`));
    handlers.get('chat.busy')!(new MessageEvent('chat.busy', { data: '{"agentId":"a","sessionId":"s1","busy":true}' }));
    handlers.get('heartbeat')!(new MessageEvent('heartbeat', { data: '{}' }));
    expect(urls).toEqual(['/api/maestro/v1/panel/events']);
    expect(events).toEqual(['chat.busy:true', 'heartbeat:undefined']);
    stop();
    expect(closed).toBe(true);
  });
});

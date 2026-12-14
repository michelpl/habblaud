// The dev-maestro chat proxy (server/maestro/proxy.ts): repassa REST, multipart e SSE sem buffer, preserva
// method/query/status and rejects Hub routes outside the allowlist. The fake Hub is a local http.Server.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createMaestroProxy, hubPathOf, isAllowedRoute, type MaestroProxy } from './proxy';

interface Received {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))));
});

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

/** Starts a fake Hub (the handler receives and responds to requests) and a Habblaud server with only the proxy. */
async function startPair(handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void): Promise<{ hubPort: number; appPort: number; received: Received[] }> {
  const received: Received[] = [];
  const hub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      received.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body });
      handler(req, res, body);
    });
  });
  const hubPort = await listen(hub);
  const proxy: MaestroProxy = createMaestroProxy({ hubUrl: `http://127.0.0.1:${hubPort}`, timeoutMs: 2_000 });
  const app = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!proxy(req, res, url)) {
      res.writeHead(404);
      res.end('not proxy');
    }
  });
  const appPort = await listen(app);
  return { hubPort, appPort, received };
}

async function request(port: number, path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`http://127.0.0.1:${port}${path}`, init);
}

describe('maestro proxy', () => {
  it('maps public paths onto the Hub API and keeps query strings', () => {
    expect(hubPathOf('/api/maestro')).toBe('/api');
    expect(hubPathOf('/api/maestro/v1/agents')).toBe('/api/v1/agents');
    expect(hubPathOf('/api/other')).toBeUndefined();
    expect(isAllowedRoute('/api/v1/agents/x/panel-chat/history')).toBe(true);
    expect(isAllowedRoute('/api/v1/agents/x/panel-chat/messages', 'POST')).toBe(true);
    expect(isAllowedRoute('/api/v1/agents', 'POST')).toBe(false);
    expect(isAllowedRoute('/api/v1/agents/x/panel-chat/history', 'DELETE')).toBe(false);
    expect(isAllowedRoute('/api/v1/agents/dev-maestro/project-files/content')).toBe(true);
    expect(isAllowedRoute('/api/v1/agents/dev-maestro/project-files/content', 'POST')).toBe(false);
    expect(isAllowedRoute('/api/v1/agents/dev-maestro/project-files')).toBe(false);
    expect(isAllowedRoute('/api/v1/work/library/files/content')).toBe(true);
    expect(isAllowedRoute('/api/v1/work/library/files/content', 'DELETE')).toBe(false);
    expect(isAllowedRoute('/api/v1/work/library/files')).toBe(false);
    expect(isAllowedRoute('/api/v1/vault/secrets')).toBe(false);
    expect(isAllowedRoute('/api/v1/agents/x/../y')).toBe(false);
  });

  it('forwards REST requests and responses', async () => {
    const { appPort, received } = await startPair((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [{ id: 'dev-maestro' }] }));
    });
    const res = await request(appPort, '/api/maestro/v1/agents?limit=5', {
      headers: { accept: 'application/json', 'x-habblaud': 'yes' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [{ id: 'dev-maestro' }] });
    expect(received[0]).toMatchObject({ method: 'GET', path: '/api/v1/agents?limit=5' });
    expect(received[0]!.headers['x-habblaud']).toBe('yes');
  });

  it('streams SSE chunks without buffering the whole response', async () => {
    let release: (() => void) | undefined;
    const released = new Promise<void>((done) => (release = done));
    const { appPort } = await startPair((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('event: chat.delta\ndata: {"n":1}\n\n');
      void released.then(() => {
        res.write('event: chat.delta\ndata: {"n":2}\n\n');
        res.end();
      });
    });
    const res = await request(appPort, '/api/maestro/v1/panel/events');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain('"n":1');
    release!();
    let rest = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).toContain('"n":2');
  });

  it('forwards a panel-chat send as JSON and streams its SSE reply', async () => {
    const { appPort, received } = await startPair((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('event: routing\ndata: {"label":"Respondendo"}\n\nevent: done\ndata: {"ok":true}\n\n');
    });
    const body = { message: 'oi', sessionId: 'sess_1', mode: 'agent' as const };
    const res = await request(appPort, '/api/maestro/v1/agents/agent-1/panel-chat/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(await res.text()).toContain('"label":"Respondendo"');
    expect(received[0]).toMatchObject({ method: 'POST', path: '/api/v1/agents/agent-1/panel-chat/messages' });
    expect(JSON.parse(received[0]!.body.toString())).toEqual(body);
  });

  it('forwards multipart bodies untouched', async () => {
    const { appPort, received } = await startPair((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const form = new FormData();
    form.append('conversationId', 'sess_1');
    form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
    const res = await request(appPort, '/api/maestro/v1/panel-chat/agents/agent-1/attachments', { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const got = received[0]!;
    expect(got.method).toBe('POST');
    expect(String(got.headers['content-type'])).toContain('multipart/form-data; boundary=');
    expect(got.body.toString('utf8')).toContain('hello');
    expect(got.body.toString('utf8')).toContain('sess_1');
  });

  it('preserves upstream errors and reports an unavailable Hub', async () => {
    const { appPort } = await startPair((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"hub_busy"}');
    });
    const failed = await request(appPort, '/api/maestro/v1/agents');
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: 'hub_busy' });

    const hubPort = (await new Promise<number>((resolve) => {
      const probe = createServer();
      servers.push(probe);
      probe.listen(0, '127.0.0.1', () => {
        const port = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(port));
      });
    })) as number;
    const proxy = createMaestroProxy({ hubUrl: `http://127.0.0.1:${hubPort}`, timeoutMs: 500 });
    const app = createServer((req, res) => {
      if (!proxy(req, res, new URL(req.url ?? '/', 'http://localhost'))) res.end();
    });
    const port = await listen(app);
    const down = await request(port, '/api/maestro/v1/agents');
    expect(down.status).toBe(502);
    expect(await down.json()).toEqual({ error: 'maestro_unavailable' });
  });

  it('refuses Hub routes outside the chat allowlist without calling the Hub', async () => {
    const { appPort, received } = await startPair((_req, res) => res.end('{}'));
    const res = await request(appPort, '/api/maestro/v1/vault/secrets');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'maestro_route_not_allowed' });
    const write = await request(appPort, '/api/maestro/v1/tasks', { method: 'POST', body: '{}' });
    expect(write.status).toBe(404);
    const createAgent = await request(appPort, '/api/maestro/v1/agents', { method: 'POST', body: '{}' });
    expect(createAgent.status).toBe(404);
    expect(received).toHaveLength(0);
  });

  it('does not require a loopback Host (Tailscale name works)', async () => {
    const { appPort } = await startPair((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const res = await request(appPort, '/api/maestro/v1/health', { headers: { host: 'homeserver.tailc55275.ts.net:4747' } });
    expect(res.status).toBe(200);
  });

  it('serves project files as attachments even if the Hub forgot the disposition', async () => {
    const { appPort, received } = await startPair((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<script>1<\/script>');
    });
    const res = await request(appPort, '/api/maestro/v1/agents/dev-maestro/project-files/content?path=tmp%2Fa.html');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe('attachment');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(received[0]!.path).toBe('/api/v1/agents/dev-maestro/project-files/content?path=tmp%2Fa.html');
  });

  it('keeps the Hub attachment filename for project files', async () => {
    const { appPort } = await startPair((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': "attachment; filename*=UTF-8''hello-world.txt" });
      res.end('hello world');
    });
    const res = await request(appPort, '/api/maestro/v1/agents/dev-maestro/project-files/content?path=a');
    expect(res.headers.get('content-disposition')).toContain('hello-world.txt');
    expect(await res.text()).toBe('hello world');
  });

  it('passes the project-file redirect to the Library item through untouched', async () => {
    const { appPort } = await startPair((_req, res) => {
      res.writeHead(302, { Location: '../../../work/library/files/content?path=blf_1&download=1' });
      res.end();
    });
    const res = await request(appPort, '/api/maestro/v1/agents/dev-maestro/project-files/content?path=a.txt', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('../../../work/library/files/content?path=blf_1&download=1');
    expect(new URL(res.headers.get('location')!, 'http://h/api/maestro/v1/agents/dev-maestro/project-files/content').pathname).toBe('/api/maestro/v1/work/library/files/content');
  });
});

// Proxy for dev-maestro chat (/api/maestro/* -> Hub /api/v1/*). The browser only talks to Habblaud: its server
// Node forwards REST, multipart uploads, and SSE to the Hub by service name on the shared Docker network. This avoids
// CORS, publishing another Hub port, and serves chat from the same origin (including the
// Tailscale hostname). The Hub remains the sole source of truth for history, ordering, plans, and attachments.
//
// The route list is intentionally closed: the proxy forwards only dev-maestro chat/state routes. Any other
// Hub route (vault, plugins, workflows, agent writes, task writes) is rejected here and never reaches the Hub.
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { tr } from '../../shared/i18n';

/** Public prefix used by the browser. */
export const MAESTRO_PREFIX = '/api/maestro';

/** Read-only project file download; always served as an attachment. */
const PROJECT_FILE = /^\/api\/v1\/agents\/[^/]+\/project-files\/content$/;

/** Hub Library file content; always served as an attachment through this proxy. */
const LIBRARY_FILE = /^\/api\/v1\/work\/library\/files\/content$/;

/** Hub routes allowed by path and HTTP method. */
const ALLOWED: readonly { method: string; path: RegExp }[] = [
  { method: 'GET', path: /^\/api\/v1\/health$/ },
  { method: 'GET', path: /^\/api\/v1\/agents$/ },
  { method: 'GET', path: /^\/api\/v1\/agents\/avatars$/ },
  { method: 'GET', path: /^\/api\/v1\/agents\/panel-chat\/last-agent-messages$/ },
  { method: 'GET', path: /^\/api\/v1\/agents\/[^/]+\/panel-chat\/(sessions|history|plan-content)$/ },
  { method: 'POST', path: /^\/api\/v1\/agents\/[^/]+\/panel-chat\/(sessions|messages)$/ },
  { method: 'POST', path: /^\/api\/v1\/panel-chat\/agents\/[^/]+\/attachments$/ },
  { method: 'GET', path: /^\/api\/v1\/panel-chat\/status$/ },
  { method: 'GET', path: /^\/api\/v1\/panel\/events$/ },
  { method: 'GET', path: /^\/api\/v1\/tasks\/[^/]+(\/feed)?$/ },
  // Files the agent produced in its project folder (the Hub validates the path against the agent's roots).
  { method: 'GET', path: PROJECT_FILE },
  // Hub Library download (blob id from the Hub's own delivered-file links or from the project-files redirect).
  { method: 'GET', path: LIBRARY_FILE },
];

/** Headers that do not cross the proxy (they belong to the hop, not the message). */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

export interface MaestroProxyOptions {
  /** Hub base URL, without a trailing slash (for example: http://devmaestro-hub-api:8080). */
  hubUrl: string;
  /** Time allowed for the Hub to respond (does not apply to an open SSE stream). */
  timeoutMs?: number;
}

export interface MaestroProxy {
  /** Handles the request and returns true; false when the path is not proxied. */
  (req: IncomingMessage, res: ServerResponse, url: URL): boolean;
}

/** Allowed dev-maestro chat/state route (Hub path without the prefix). */
export function isAllowedRoute(path: string, method = 'GET'): boolean {
  if (path.includes('..')) return false;
  return ALLOWED.some((route) => route.method === method.toUpperCase() && route.path.test(path));
}

/** Hub path corresponding to a public Habblaud URL (`/api/maestro/v1/...` -> `/api/v1/...`). */
export function hubPathOf(pathname: string): string | undefined {
  if (pathname === MAESTRO_PREFIX) return '/api';
  if (!pathname.startsWith(`${MAESTRO_PREFIX}/`)) return undefined;
  return `/api${pathname.slice(MAESTRO_PREFIX.length)}`;
}

function sendError(res: ServerResponse, status: number, error: string): void {
  const body = JSON.stringify({ error });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function headersFor(target: URL, req: IncomingMessage): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    out[name] = value;
  }
  out.host = target.host;
  return out;
}

/**
 * Creates the proxy. The handler is asynchronous internally, but Habblaud’s server API is synchronous (returns true once
 * handled): the request is accepted immediately and the response arrives when the Hub responds.
 */
export function createMaestroProxy(options: MaestroProxyOptions): MaestroProxy {
  const base = options.hubUrl.replace(/\/+$/, '');
  const parsedBase = new URL(base);
  const agent = parsedBase.protocol === 'https:' ? https : http;
  const timeoutMs = options.timeoutMs ?? 30_000;

  return (req, res, url) => {
    const hubPath = hubPathOf(url.pathname);
    if (hubPath === undefined) return false;
    if (!isAllowedRoute(hubPath, req.method ?? 'GET')) {
      req.resume();
      sendError(res, 404, 'maestro_route_not_allowed');
      return true;
    }

    const target = new URL(`${base}${hubPath}${url.search}`);
    let upstream: http.ClientRequest;
    try {
      upstream = agent.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || undefined,
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers: headersFor(target, req),
        },
        (up) => {
          // SSE stays open: clear the hop timeout as soon as the Hub responds (the stream duration belongs to the Hub).
          upstream.setTimeout(0);
          const headers: http.OutgoingHttpHeaders = {};
          for (const [name, value] of Object.entries(up.headers)) {
            if (value === undefined || HOP_BY_HOP.has(name)) continue;
            headers[name] = value;
          }
          if ((PROJECT_FILE.test(hubPath) || LIBRARY_FILE.test(hubPath)) && (up.statusCode ?? 0) === 200) {
            // Defense in depth: file bytes never render inline on the Habblaud origin.
            const disposition = String(headers['content-disposition'] ?? '');
            if (!/^attachment/i.test(disposition)) headers['content-disposition'] = 'attachment';
            headers['x-content-type-options'] = 'nosniff';
          }
          res.writeHead(up.statusCode ?? 502, headers);
          if (/^text\/event-stream/i.test(String(up.headers['content-type'] ?? ''))) res.socket?.setTimeout(0);
          up.pipe(res);
          up.on('error', () => res.destroy());
        },
      );
    } catch {
      req.resume();
      sendError(res, 502, 'maestro_unavailable');
      return true;
    }

    upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('maestro_timeout')));
    upstream.on('error', () => {
      if (!res.headersSent) sendError(res, 502, 'maestro_unavailable');
      else res.destroy();
    });
    // Client disconnected (closed the tab or cancelled SSE): close the Hub connection too.
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => {
      if (!res.writableEnded) upstream.destroy();
    });
    req.pipe(upstream);
    return true;
  };
}

/** Log message when the proxy is not configured. */
export function maestroOffReason(): string {
  return tr('chat do dev-maestro desligado: defina MAESTRO_HUB_URL (no Docker, o nome do serviço do Hub)');
}

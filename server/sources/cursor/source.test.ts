import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { appendFileSync, mkdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createApiHandler } from '../../http/app';
import { Hub } from '../../http/sse';
import { TerminalStreams } from '../../http/terminal';
import { PermissionRegistry } from '../../permissions/registry';
import { groupProjects, onlyProject } from '../../../shared/projects';
import { AccountsService } from '../../accounts/service';
import { NameStore } from '../../model/names';
import { Office, OFFLINE_GRACE_MS } from '../../model/office';
import { tempDir } from '../../test/fixtures';
import { SourceSet } from '../source';
import { RECENT_MS } from './files';
import { CursorSource, WORKING_MS } from './source';

const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';
const child = '33333333-3333-4333-8333-333333333333';
const prompt = (text = 'PRIVATE prompt') => JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text }] } }) + '\n';
const tool = JSON.stringify({ role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Shell', input: { command: 'PRIVATE command' } }] } }) + '\n';
const success = '{"type":"turn_ended","status":"success"}\n';
const error = '{"type":"turn_ended","status":"error","error":"PRIVATE error"}\n';
const id = (sid = a, project = 'one-app') => `cursor:${project}:${sid}`;

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
});

function setup() {
  const { dir: base, cleanup } = tempDir('cursor-test-');
  let clock = Math.floor(Date.now() / 1000) * 1000;
  const now = () => clock;
  let office: Office;
  const accounts = new AccountsService({ dirs: [], home: base, env: {}, now, onChange: () => office?.markDirty() });
  const sources = new SourceSet();
  office = new Office({
    names: new NameStore(null), version: 'test', startedAt: now(), accounts: (sessions) => accounts.list(sessions),
    sources: () => sources.sources(), accountName: (id) => accounts.find(id)?.detected.name, now,
  });
  const source = new CursorSource({ base, office, accounts, now });
  sources.add(source);
  cleanups.push(cleanup, () => sources.stop());
  const session = (sid = a, project = 'one-app') => join(base, 'projects', project, 'agent-transcripts', sid, sid + '.jsonl');
  const write = (path: string, bytes: string | Buffer, at = now(), append = false) => {
    mkdirSync(dirname(path), { recursive: true });
    (append ? appendFileSync : writeFileSync)(path, bytes);
    utimesSync(path, at / 1000, at / 1000);
  };
  const meta = (workspace: string, cwd: string, sid = a) =>
    write(join(base, 'chats', workspace, sid, 'meta.json'), JSON.stringify({ cwd, schemaVersion: 1 }));
  const poll = (elapsed = 1_000) => {
    clock += elapsed;
    source.poll();
    office.tick();
    return office.commit();
  };
  return { base, office, accounts, source, sources, session, write, meta, now, poll };
}

it('discovers mixed local origins at startup and later without enrollment and keeps the same identity across prompts', async () => {
  const w = setup();
  w.write(w.session(), prompt() + success);
  await w.sources.start();
  let commit = w.office.commit();
  expect(commit.feed).toEqual([]);
  expect(commit.notices).toEqual([]);
  expect(commit.snapshot.agents[0]).toMatchObject({ id: id(), provider: 'cursor', status: 'idle', activity: { kind: 'done' } });
  expect(commit.snapshot.accounts).toEqual([expect.objectContaining({ name: 'Cursor', provider: 'cursor', sessions: 1 })]);
  expect(commit.snapshot.meta.sources).toEqual([expect.objectContaining({ provider: 'cursor', sessions: 1 })]);
  expect(w.sources.transcriptPathOf(id())).toBeUndefined();

  w.write(w.session(b), prompt('a second local chat with the same record shape'));
  w.write(w.session(), prompt(), w.now(), true);
  commit = w.poll();
  expect(commit.snapshot.agents.map((agent) => [agent.id, agent.roomId, agent.status])).toEqual([
    [id(), 'cursor-project:one-app', 'working'], [id(b), 'cursor-project:one-app', 'working'],
  ]);
  w.write(w.session(a, 'two-app'), prompt());
  const snapshot = w.poll().snapshot;
  expect(snapshot.rooms.map((r) => r.id)).toEqual(['cursor-project:one-app', 'cursor-project:two-app']);
  const projects = groupProjects(snapshot);
  expect(projects.map((p) => p.sessions.length)).toEqual([2, 1]);
  expect(onlyProject(snapshot, projects[1].root).agents.map((agent) => agent.id)).toEqual([id(a, 'two-app')]);
});

it('moves the parent and child on uniquely matched metadata, falls back on conflict and confirms child outcomes', () => {
  const w = setup();
  const sub = join(dirname(w.session()), 'subagents', child + '.jsonl');
  w.write(w.session(), prompt());
  w.poll();
  w.write(sub, tool);
  expect(w.poll().snapshot.agents).toEqual([
    expect.objectContaining({ id: id(), roomId: 'cursor-project:one-app' }),
    expect.objectContaining({ parentId: id(), kind: 'sub', provider: 'cursor', status: 'working' }),
  ]);
  w.meta('workspace-hash', '/desired/repo');
  expect(w.poll().snapshot.agents.map((agent) => agent.roomId)).toEqual(['/desired/repo', '/desired/repo']);
  w.meta('workspace-hash', '/new/repo');
  expect(w.poll().snapshot.agents.map((agent) => agent.roomId)).toEqual(['/new/repo', '/new/repo']);
  w.meta('second-hash', '/conflicting/repo');
  expect(w.poll().snapshot.agents.map((agent) => agent.roomId)).toEqual(['cursor-project:one-app', 'cursor-project:one-app']);
  expect(w.office.roomPath('cursor-project:one-app')).toBeUndefined();

  w.write(sub, error, w.now(), true);
  const failure = w.poll();
  expect(failure.snapshot.agents[1]).toMatchObject({ status: 'done', activity: { kind: 'error' } });
  expect(failure.notices.some((n) => n.level === 'success')).toBe(false);
  w.write(sub, tool, w.now(), true);
  w.poll();
  w.write(sub, success, w.now(), true);
  expect(w.poll().snapshot.agents[1]).toMatchObject({ status: 'done', activity: { kind: 'done' } });
});

it('buffers byte-split records and ignores malformed lines, timestamps from old events and timestamp-free touches', () => {
  const w = setup();
  const bytes = Buffer.from(prompt('ação'));
  const split = bytes.indexOf(Buffer.from('ç')) + 1;
  w.write(w.session(), bytes.subarray(0, split));
  w.write(w.session(b), prompt() + success, w.now() - RECENT_MS - 1_000);
  expect(w.poll().snapshot.agents).toEqual([]);
  w.write(w.session(), Buffer.concat([bytes.subarray(split), Buffer.from('{\n{"type":"unknown"}\n')]), w.now(), true);
  utimesSync(w.session(b), w.now() / 1000, w.now() / 1000);
  const result = w.poll();
  expect(result.snapshot.agents.map((agent) => agent.id)).toEqual([id()]);
  expect(result.snapshot.agents[0].activity?.kind).toBe('prompt');
  w.write(w.session(b), JSON.stringify({ type: 'tool_use', name: 'Read', timestamp: w.now() - RECENT_MS - 1_000 }) + '\n', w.now(), true);
  expect(w.poll().snapshot.agents.map((agent) => agent.id)).toEqual([id()]);
  expect(JSON.stringify(result)).not.toContain('ação');
});

it('uses quiet and missing-file grace, skips replay on replacement and reappears on fresh evidence', () => {
  const w = setup();
  w.write(w.session(), prompt() + tool);
  expect(w.poll().snapshot.agents[0]).toMatchObject({ status: 'working', activity: { kind: 'run' } });
  const quiet = w.poll(WORKING_MS);
  expect(quiet.snapshot.agents[0]).toMatchObject({ status: 'idle', activity: { kind: 'run' } });
  expect(quiet.feed).toEqual([]);
  const replacement = w.session() + '.replacement';
  w.write(replacement, prompt() + tool + error);
  renameSync(replacement, w.session());
  const replaced = w.poll();
  expect(replaced.snapshot.agents[0]).toMatchObject({ status: 'idle', activity: { kind: 'error' } });
  expect(replaced.feed.map((i) => i.activity.kind)).toEqual(['error']);
  expect(JSON.stringify(replaced)).not.toContain('PRIVATE');

  const sub = join(dirname(w.session()), 'subagents', child + '.jsonl');
  w.write(sub, tool);
  expect(w.poll().snapshot.agents[1]?.status).toBe('working');
  w.poll(WORKING_MS);
  expect(w.office.get(`${id()}:sub:${child}`)?.status).toBe('done');
  w.write(sub, tool, w.now(), true);
  w.poll();
  rmSync(w.session());
  expect(w.poll().snapshot.agents[0].status).toBe('idle');
  const gone = w.poll(3_000);
  expect(gone.snapshot.agents.map((agent) => agent.status)).toEqual(['offline', 'done']);
  expect(JSON.stringify(gone.notices)).not.toContain('encerrou a sessão');
  w.poll(OFFLINE_GRACE_MS);
  expect(w.office.list()).toHaveLength(0);
  w.write(w.session(), prompt('new evidence'));
  expect(w.poll().snapshot.agents[0]).toMatchObject({ id: id(), status: 'working' });
  expect(w.poll(RECENT_MS).snapshot.agents[0]).toMatchObject({ id: id(), status: 'offline' });
});

it('rejects cloud markers, cloud cache paths, unlinked children and symlink escapes', () => {
  const w = setup();
  w.write(w.session(a, 'cloud-agents'), prompt());
  w.write(join(w.base, 'cloud', a, a + '.jsonl'), prompt());
  w.write(w.session(a), prompt() + '{"origin":"remote_agent"}\n');
  w.write(join(dirname(w.session(b)), 'subagents', child + '.jsonl'), tool);
  symlinkSync(w.session(a), w.session(b));
  expect(w.poll().snapshot.agents).toEqual([]);
});

it('reports the Cursor account and count over HTTP and exposes no terminal or approval target', () => {
  const w = setup();
  w.write(w.session(), prompt());
  w.poll();
  const hub = new Hub(w.office);
  const terminals = new TerminalStreams({ office: w.office, transcriptPathOf: (id) => w.sources.transcriptPathOf(id) });
  const api = createApiHandler({
    office: w.office, hub, accounts: w.accounts, sources: () => w.sources.sources(),
    version: 'test', inDocker: false, terminal: true, terminals,
  });
  const request = (path: string) => {
    const req = new IncomingMessage(new Socket());
    req.method = 'GET';
    req.headers.host = 'localhost:4747';
    const res = new ServerResponse(req);
    let body: unknown;
    res.end = (chunk?: unknown) => {
      if (typeof chunk === 'string') body = JSON.parse(chunk);
      return res;
    };
    expect(api(req, res, new URL(path, 'http://localhost:4747'))).toBe(true);
    return { status: res.statusCode, body };
  };
  expect(request('/api/health')).toMatchObject({
    status: 200, body: { sources: [{ provider: 'cursor', sessions: 1 }], accounts: [{ provider: 'cursor', id: 'cursor' }] },
  });
  expect(request('/api/snapshot')).toMatchObject({
    status: 200, body: { agents: [{ provider: 'cursor' }], meta: { sources: [{ provider: 'cursor', sessions: 1 }] } },
  });
  expect(request(`/api/agents/${encodeURIComponent(id())}/terminal`).status).toBe(404);
  const permissions = new PermissionRegistry({
    office: w.office, viewers: () => 1, transcriptPathOf: () => undefined,
  });
  expect(permissions.register({ session_id: id(), tool_name: 'Read', tool_input: { file_path: '/fixture' }, cwd: '/fixture' }))
    .toEqual({ skip: 'unknown-session' });
});

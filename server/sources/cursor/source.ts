import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { tr } from '../../../shared/i18n';
import type { Activity, SourceInfo } from '../../../shared/types';
import type { AccountsService } from '../../accounts/service';
import type { Office } from '../../model/office';
import { normalizeCwd } from '../../model/rooms';
import type { AgentSource } from '../source';
import { FileTail } from '../tail';
import { childFiles, fileStat, localRoots, mainFiles, metadataCwd, metadataPath, metadataWorkspaces, openCursorFile, READ_BYTES, RECENT_MS, type CursorFile, type CursorRoot } from './files';
import { hasCloudMarker, parseCursorLine, type CursorEvent } from './transcript';

const POLL_MS = 1_000;
export const WORKING_MS = 90_000;
const MISSING_MS = 3_000;
const REMEMBERED_LINES = 8_192;

type ObservedEvent = CursorEvent & { id: string; at: number };
class Stream {
  private tail: FileTail;
  private seen = new Map<string, number>();
  private knownFromPrevious = new Map<string, number>();
  private generation = 0;
  private line = 0;
  private first = true;
  private stat?: Stats;
  cloud = false;
  last?: ObservedEvent;
  cwd?: string;
  present = false;
  missingSince?: number;

  constructor(readonly id: string, readonly path: string) {
    this.tail = new FileTail(path, { maxChunk: READ_BYTES, openFile: openCursorFile });
  }

  read(now: number, stat: Stats): ObservedEvent[] {
    if (this.stat?.ino === stat.ino && this.stat.dev === stat.dev && this.stat.mtimeMs === stat.mtimeMs &&
        this.stat.ctimeMs === stat.ctimeMs && this.tail.offset === stat.size) return [];
    const mtime = stat.mtimeMs;
    try {
      const first = this.first;
      if (first) this.tail.seekTail(READ_BYTES);
      let read = this.tail.read();
      if (read.missing) return [];
      this.first = false;
      this.stat = stat;
      const replaced = read.reset;
      if ((first || replaced) && stat.size > READ_BYTES && hasCloudMarker(this.path)) {
        this.cloud = true;
        return [];
      }
      if (replaced) {
        for (const [hash, count] of this.seen) {
          this.knownFromPrevious.set(hash, Math.max(count, this.knownFromPrevious.get(hash) ?? 0));
        }
        while (this.knownFromPrevious.size > REMEMBERED_LINES) this.knownFromPrevious.delete(this.knownFromPrevious.keys().next().value!);
        this.seen.clear();
        this.generation++;
        this.line = 0;
        this.tail.seekTail(READ_BYTES);
        read = this.tail.read();
      }

      const events: ObservedEvent[] = [];
      for (const line of read.lines) {
        const key = `${this.id}:${this.generation}:${this.line++}`;
        const parsed = parseCursorLine(line);
        if (!parsed) continue;
        if (parsed.cloud) {
          this.cloud = true;
          return [];
        }
        if (this.cloud) continue;
        const hash = createHash('sha256').update(line).digest('base64url');
        const count = (this.seen.get(hash) ?? 0) + 1;
        this.seen.set(hash, count);
        if (this.seen.size > REMEMBERED_LINES) this.seen.delete(this.seen.keys().next().value!);
        if (replaced && count <= (this.knownFromPrevious.get(hash) ?? 0)) {
          continue;
        }
        for (const [index, event] of parsed.events.entries()) {
          const at = event.at === undefined ? Math.min(now, first || replaced ? mtime : now) : event.at;
          if (at < now - RECENT_MS || at > now + POLL_MS) continue;
          if (!this.last || at >= this.last.at) {
            const observed = { ...event, at, id: `${key}:${index}` };
            this.last = observed;
            if (event.cwd) this.cwd = event.cwd;
            events.push(observed);
          }
        }
      }
      return events;
    } catch {
      // An optional Cursor input is unreadable. Never log transcript contents or filesystem diagnostics.
      return [];
    }
  }
}

interface Session {
  stream: Stream;
  root: CursorRoot;
  cwd?: string;
  children: Map<string, Stream>;
}

interface Options {
  office: Office;
  accounts: AccountsService;
  base: string;
  roots?: readonly CursorRoot[];
  now?: () => number;
}

export class CursorSource implements AgentSource {
  readonly provider = 'cursor';
  private sessions = new Map<string, Session>();
  private timer?: ReturnType<typeof setInterval>;
  private account?: string;
  private readonly now: () => number;
  private count = 0;

  constructor(private readonly opts: Options) {
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.opts.office.beginBoot();
    try {
      this.poll(true);
    } finally {
      this.opts.office.endBoot();
    }
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const { stream } of this.sessions.values()) this.leave(stream);
    this.sessions.clear();
    this.count = 0;
    if (this.account) this.opts.accounts.setProviderAccounts(this.provider, []);
    this.account = undefined;
  }

  sources(): SourceInfo[] {
    return this.account ? [{ provider: this.provider, label: this.account, path: '', ok: true, sessions: this.count }] : [];
  }

  transcriptPathOf(): undefined {
    return undefined;
  }

  poll(boot = false): void {
    const { accounts, base, office } = this.opts;
    const roots = this.opts.roots ?? localRoots(base);
    if (roots.length && !this.account) {
      this.account = accounts.setProviderAccounts(this.provider, [{
        dir: base, detected: { id: 'cursor', provider: this.provider, configDir: base, name: 'Cursor', short: 'C', color: '#9ca8ce' },
      }])[0]?.id;
    }
    if (!this.account) return;
    const owners = new Map<string, number>();
    for (const root of roots) {
      for (const file of mainFiles(root)) {
        owners.set(file.id, (owners.get(file.id) ?? 0) + 1);
        const id = `cursor:${root.project}:${file.id}`;
        if (!this.sessions.has(id)) this.sessions.set(id, { stream: new Stream(id, file.path), root, children: new Map() });
      }
    }
    const now = this.now();
    const workspaces = metadataWorkspaces(base);
    let count = 0;
    for (const [key, session] of this.sessions) {
      const { stream, root, children } = session;
      const stat = fileStat(stream.path, 'file');
      if (!stat) {
        stream.missingSince ??= now;
        if (now - stream.missingSince >= MISSING_MS) {
          this.leave(stream);
          for (const child of children.values()) child.present = false;
        }
        // Keep the cursor across temporary disappearance and replacement.
        if (now - stream.missingSince >= RECENT_MS) this.sessions.delete(key);
        if (stream.present) count++;
        continue;
      }
      stream.missingSince = undefined;
      const firstAdmission = !stream.present;
      const events = stream.read(now, stat);
      const last = stream.last;
      if (stream.cloud || !last || now - last.at >= RECENT_MS) {
        this.leave(stream);
        for (const child of children.values()) child.present = false;
        continue;
      }
      if (firstAdmission && !events.length) continue;

      const sid = key.slice(key.lastIndexOf(':') + 1);
      const meta = owners.get(sid) === 1 ? metadataCwd(metadataPath(base, workspaces, sid)) : undefined;
      const cwd = stream.cwd && meta && normalizeCwd(stream.cwd) !== normalizeCwd(meta) ? undefined : stream.cwd ?? meta;
      const room = cwd ?? { cursorProject: root.project };
      if (firstAdmission) {
        office.addMain({
          id: key, provider: this.provider, account: this.account, sessionId: key,
          cwd: room, role: tr('Agente principal'), startedAt: last.at,
          status: this.working(last, now) ? 'working' : 'idle',
        });
        stream.present = true;
      }
      if (firstAdmission || session.cwd !== cwd) office.moveMain(key, room);
      session.cwd = cwd;
      this.updateMain(stream, events, now, boot, firstAdmission);

      for (const file of childFiles(root, sid)) this.updateChild(session, file, now, boot || firstAdmission);
      for (const child of children.values()) {
        if (child.present && (!child.last || now - child.last.at >= WORKING_MS)) {
          office.completeSub(child.id, { notify: false, activity: false });
          child.present = false;
        }
      }
      count++;
    }
    if (this.count !== count) {
      this.count = count;
      office.markDirty();
    }
  }

  private working(event: ObservedEvent, now: number): boolean {
    return event.state === 'working' && now - event.at < WORKING_MS;
  }

  private leave(stream: Stream): void {
    if (!stream.present) return;
    this.opts.office.closeMain(stream.id, 'unobserved');
    stream.present = false;
  }

  private activity(stream: Stream, event: ObservedEvent, feed: boolean): void {
    const activity: Activity = {
      ...event.activity, id: event.id, at: event.at,
      ...(event.state === 'error' ? { error: true } : {}),
    };
    this.opts.office.addActivity(stream.id, activity, true, { feed });
  }

  private updateMain(stream: Stream, events: ObservedEvent[], now: number, boot: boolean, admitting: boolean): void {
    const { office } = this.opts;
    const last = stream.last!;
    if (boot || admitting) {
      this.activity(stream, last, !boot);
    } else {
      for (const event of events) {
        this.activity(stream, event, true);
        office.setStatus(stream.id, event.state === 'working' ? 'working' : 'idle', undefined, { complete: event.state === 'success' });
      }
    }
    office.setStatus(stream.id, this.working(last, now) ? 'working' : 'idle', undefined, { complete: false });
  }

  private updateChild(parent: Session, file: CursorFile, now: number, initial: boolean): void {
    const { office } = this.opts;
    let child = parent.children.get(file.id);
    if (!child) {
      child = new Stream(`${parent.stream.id}:sub:${file.id}`, file.path);
      parent.children.set(file.id, child);
    }
    const stat = fileStat(file.path, 'file');
    if (!stat) return;
    const events = child.read(now, stat);
    if (child.cloud) {
      if (child.present) office.completeSub(child.id, { notify: false, activity: false });
      child.present = false;
      return;
    }
    const last = child.last;
    if (!last || !events.length) return;
    if (!child.present) {
      if (!this.working(last, now) && (initial || now - last.at >= WORKING_MS || !events.some((e) => this.working(e, now)))) return;
      child.present = office.addSub({
        id: child.id, parentId: parent.stream.id, sessionId: file.id,
        role: tr('Subagente'), background: false, startedAt: events[0].at,
      });
    }
    if (!child.present) return;
    for (const event of initial ? [last] : events) this.activity(child, event, !initial);
    if (last.state !== 'working') {
      office.completeSub(child.id, { notify: !initial && last.state === 'success', activity: false });
      child.present = false;
    }
  }
}

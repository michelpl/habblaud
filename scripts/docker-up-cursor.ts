import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  childFiles, CHILD_LIMIT, entries, fileStat, localRoots, mainFiles, metadataCwd, metadataPath, metadataWorkspaces, openCursorFile,
  READ_BYTES, RECENT_MS, SESSION_LIMIT, sessionId, type CursorFile, type CursorRoot,
} from '../server/sources/cursor/files';
import { hasCloudMarker } from '../server/sources/cursor/transcript';
import { FileTail } from '../server/sources/tail';
import type { BindMount } from './docker-up-mounts';

const childName = (name: string): boolean => name.endsWith('.jsonl') && sessionId(name.slice(0, -6));

export function transcriptOnly(root: CursorRoot): boolean {
  const sessions = entries(root.path, SESSION_LIMIT);
  return !!sessions && sessions.every((id) => {
    if (!sessionId(id)) return false;
    const dir = join(root.path, id);
    const contents = entries(dir, 2);
    return !!contents && contents.every((name) => {
      const path = join(dir, name);
      if (name === id + '.jsonl') return !!fileStat(path, 'file');
      if (name !== 'subagents') return false;
      const children = entries(path, CHILD_LIMIT);
      return !!children && children.every((child) =>
        childName(child) && child !== id + '.jsonl' && !!fileStat(join(path, child), 'file'));
    });
  });
}

export interface CursorStage {
  root: CursorRoot;
  target: string;
}

export function planCursorMounts(base: string, stageDir: string, now = Date.now()): { binds: BindMount[]; roots: string[]; staged: CursorStage[] } {
  const binds: BindMount[] = [];
  const roots: string[] = [];
  const staged: CursorStage[] = [];
  const projects = localRoots(base).map((root) => ({ root, files: mainFiles(root) }));
  const owners = new Map<string, number>();
  for (const { files } of projects) for (const file of files) owners.set(file.id, (owners.get(file.id) ?? 0) + 1);
  const workspaces = metadataWorkspaces(base);
  for (const { root, files } of projects) {
    const target = `/cursor/projects/${root.project}/agent-transcripts`;
    let source = root.path;
    if (!transcriptOnly(root)) {
      source = join(stageDir, root.project, 'agent-transcripts');
      mkdirSync(source, { recursive: true, mode: 0o755 });
      staged.push({ root, target: source });
    }
    roots.push(target);
    binds.push({ source, target });
    for (const file of files) {
      if (now - file.mtime >= RECENT_MS || owners.get(file.id) !== 1) continue;
      const metadata = metadataPath(base, workspaces, file.id);
      if (metadata && metadataCwd(metadata)) {
        const workspace = basename(dirname(dirname(metadata)));
        binds.push({ source: metadata, target: `/cursor/chats/${workspace}/${file.id}/meta.json` });
      }
    }
  }
  return { binds, roots, staged };
}

interface StagedFile {
  tail: FileTail;
  target: string;
  written: boolean;
  excluded?: boolean;
}

/** Mirrors complete JSONL lines from the allowed paths. The bind sees the same directory as sessions come and go. */
export class CursorStager {
  private files = new Map<string, StagedFile>();

  constructor(private readonly stages: CursorStage[]) {}

  poll(now = Date.now()): void {
    const found = new Set<string>();
    for (const { root, target } of this.stages) {
      for (const file of mainFiles(root)) {
        const dest = join(target, file.id);
        this.mirror(file, join(dest, file.id + '.jsonl'), now, found);
        for (const child of childFiles(root, file.id)) {
          this.mirror(child, join(dest, 'subagents', child.id + '.jsonl'), now, found);
        }
      }
    }
    for (const [path, entry] of this.files) {
      if (found.has(path)) continue;
      if (entry.written) rmSync(entry.target, { force: true });
      this.files.delete(path);
    }
  }

  private mirror(file: CursorFile, target: string, now: number, found: Set<string>): void {
    found.add(file.path);
    let entry = this.files.get(file.path);
    if (!entry) {
      const tail = new FileTail(file.path, { maxChunk: READ_BYTES, openFile: openCursorFile });
      tail.seekTail(READ_BYTES);
      entry = { tail, target, written: false };
      this.files.set(file.path, entry);
    }
    try {
      let read = entry.tail.read();
      if (read.missing) return;
      if ((read.reset || !entry.written) && entry.tail.size > READ_BYTES && !entry.excluded && hasCloudMarker(file.path)) {
        if (entry.written) rmSync(target, { force: true });
        entry.written = false;
        entry.excluded = true;
      }
      if (entry.excluded) return;
      const replace = read.reset || !entry.written;
      if (read.reset) {
        entry.tail.seekTail(READ_BYTES);
        read = entry.tail.read();
      }
      if (!read.lines.length && !read.reset && !entry.written) return;
      if (!entry.written && now - file.mtime >= RECENT_MS) return;
      if (!read.lines.length && !replace) return;
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
      const data = read.lines.length ? read.lines.join('\n') + '\n' : '';
      if (replace) {
        const temporary = join(dirname(target), '.' + basename(target) + '.tmp');
        try {
          writeFileSync(temporary, data, { mode: 0o644, flag: 'wx' });
          utimesSync(temporary, file.mtime / 1000, file.mtime / 1000);
          renameSync(temporary, target);
        } finally {
          rmSync(temporary, { force: true });
        }
      } else {
        appendFileSync(target, data);
        utimesSync(target, file.mtime / 1000, file.mtime / 1000);
      }
      entry.written = true;
    } catch {
      // Source files can go away and staging can be stopped while a poll is running.
    }
  }
}

const pointer = (stateDir: string): string => join(stateDir, 'cursor-stage-current');

export function stopCursorStaging(stateDir: string): void {
  rmSync(pointer(stateDir), { force: true });
}

export function startCursorStaging(stateDir: string, stageDir: string, stages: CursorStage[]): void {
  if (!stages.length) return stopCursorStaging(stateDir);
  const config = join(stageDir, 'worker.json');
  writeFileSync(config, JSON.stringify(stages), { mode: 0o600 });
  const temp = join(stageDir, 'current');
  writeFileSync(temp, stageDir, { mode: 0o600 });
  renameSync(temp, pointer(stateDir));
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), stateDir, stageDir], {
    detached: true, stdio: 'ignore',
  });
  child.on('error', () => {});
  child.unref();
}

export function makeCursorStageDir(stateDir: string): string {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(stateDir, 'cursor-stage-'));
}

function runWorker(stateDir: string, stageDir: string): void {
  const stager = new CursorStager(JSON.parse(readFileSync(join(stageDir, 'worker.json'), 'utf8')) as CursorStage[]);
  const poll = (): void => {
    let current: string | undefined;
    try {
      current = readFileSync(pointer(stateDir), 'utf8');
    } catch {
      // docker:down removes the pointer.
    }
    if (current !== stageDir) {
      clearInterval(timer);
      rmSync(stageDir, { recursive: true, force: true });
      return;
    }
    stager.poll();
  };
  const timer = setInterval(poll, 1_000);
  poll();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runWorker(process.argv[2], process.argv[3]);
}

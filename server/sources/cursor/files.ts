// The Cursor observer only opens files at the local transcript and exact metadata paths.
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, resolve, win32 } from 'node:path';

export const PROJECT_LIMIT = 128;
export const SESSION_LIMIT = 512;
export const CHILD_LIMIT = 128;
export const READ_BYTES = 256 * 1024;
export const RECENT_MS = 30 * 60_000;

export interface CursorRoot {
  project: string;
  path: string;
}

export interface CursorFile {
  id: string;
  path: string;
  mtime: number;
}

export const sessionId = (id: string): boolean => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);
export const projectKey = (key: string): boolean =>
  /^[\p{L}\p{N}_.-]{1,255}$/u.test(key) && key !== '.' && key !== '..' &&
  !/^(?:cloud|remote|background-agents?)(?:[-_.]|$)/i.test(key);

export function fileStat(path: string, kind: 'directory' | 'file') {
  try {
    const st = lstatSync(path);
    if (!(kind === 'directory' ? st.isDirectory() : st.isFile() && st.nlink === 1)) return;
    if (realpathSync(path) === path) return st;
  } catch {
    // Missing, unreadable, or replaced while inspecting an optional input.
  }
}

export function openCursorFile(path: string): number {
  const expected = fileStat(path, 'file');
  if (!expected) throw Object.assign(new Error(), { code: 'ENOENT' });
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (st.isFile() && st.nlink === 1 && st.ino === expected.ino && st.dev === expected.dev && realpathSync(path) === path) return fd;
  } catch {
    // Check the opened file before any reads.
  }
  closeSync(fd);
  throw Object.assign(new Error(), { code: 'ENOENT' });
}

/** Undefined means absent, unreadable or over budget. Never accept a partially audited bind. */
export function entries(path: string, limit: number): string[] | undefined {
  if (!fileStat(path, 'directory')) return;
  try {
    const dir = opendirSync(path);
    try {
      const names: string[] = [];
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (names.length >= limit) return;
        names.push(entry.name);
      }
      return names;
    } finally {
      dir.closeSync();
    }
  } catch {
    // The input can disappear between discovery and polling.
  }
}

export function localRoots(base: string): CursorRoot[] {
  const projects = join(base, 'projects');
  return (entries(projects, PROJECT_LIMIT) ?? []).flatMap((project) => {
    if (!projectKey(project)) return [];
    const path = join(projects, project, 'agent-transcripts');
    return fileStat(path, 'directory') ? [{ project, path }] : [];
  });
}

/** Container roots come from the generated override and have exactly the normal local layout. */
export function mountedRoots(raw: string | undefined): CursorRoot[] {
  try {
    const paths: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(paths) || paths.length > PROJECT_LIMIT) return [];
    return [...new Set(paths)].flatMap((path) => {
      if (typeof path !== 'string') return [];
      const project = /^\/cursor\/projects\/([^/]+)\/agent-transcripts$/.exec(path)?.[1];
      return project && projectKey(project) ? [{ project, path }] : [];
    });
  } catch {
    return [];
  }
}

export function mainFiles(root: CursorRoot): CursorFile[] {
  return (entries(root.path, SESSION_LIMIT) ?? []).flatMap((id) => {
    if (!sessionId(id)) return [];
    const path = join(root.path, id, id + '.jsonl');
    const st = fileStat(path, 'file');
    return st ? [{ id, path, mtime: st.mtimeMs }] : [];
  });
}

export function childFiles(root: CursorRoot, parent: string): CursorFile[] {
  const dir = join(root.path, parent, 'subagents');
  return (entries(dir, CHILD_LIMIT) ?? []).flatMap((name) => {
    const id = name.slice(0, -6);
    if (!name.endsWith('.jsonl') || !sessionId(id) || id === parent) return [];
    const path = join(dir, name);
    const st = fileStat(path, 'file');
    return st ? [{ id, path, mtime: st.mtimeMs }] : [];
  });
}

export function validCwd(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 4096 || /[\x00-\x1f\x7f]/.test(raw) || raw.trim() !== raw) return;
  if (raw.startsWith('/') && !raw.startsWith('//') && normalize(raw) === raw) return raw;
  if (/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+(?:\\|$))/i.test(raw) && win32.normalize(raw) === raw) return raw;
}

export function metadataWorkspaces(base: string): string[] {
  return (entries(join(base, 'chats'), PROJECT_LIMIT) ?? []).filter(projectKey);
}

export function metadataPath(base: string, workspaces: readonly string[], id: string): string | undefined {
  if (!sessionId(id)) return;
  let match: string | undefined;
  for (const workspace of workspaces) {
    if (!projectKey(workspace)) continue;
    const path = resolve(base, 'chats', workspace, id, 'meta.json');
    if (!fileStat(path, 'file')) continue;
    if (match) return;
    match = path;
  }
  return match;
}

export function metadataCwd(path: string | undefined): string | undefined {
  if (!path) return;
  try {
    const fd = openCursorFile(path);
    try {
      const buf = Buffer.alloc(16 * 1024 + 1);
      const size = readSync(fd, buf, 0, buf.length, 0);
      if (size === buf.length) return;
      const data = JSON.parse(buf.toString('utf8', 0, size));
      return validCwd(data?.cwd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Metadata is optional. The project grouping is used until a valid match appears.
  }
}

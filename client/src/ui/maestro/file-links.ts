// Download links for files an agent produced in its project folder. The Hub owns the files and the access rules; the
// client only recognises paths inside the agent's project roots (or project-relative paths) and points them at the
// Hub's project-files endpoint through the strict Maestro proxy. Absolute host paths glued onto the Habblaud origin
// (http://host:4747/mnt/storage/...) are the broken form agents emit; they are rewritten here too.

export interface FileLinkContext {
  agentId: string;
  /** Absolute project roots of the agent (project root and work directory). */
  roots: readonly string[];
  /** Proxy base, for example /api/maestro. */
  base: string;
  /** Current page origin; only same-origin absolute URLs are treated as file links. */
  origin?: string;
}

/** Download URL served by the Hub through the Maestro proxy. */
export function projectFileUrl(base: string, agentId: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/v1/agents/${encodeURIComponent(agentId)}/project-files/content?path=${encodeURIComponent(path)}`;
}

const LIBRARY_CONTENT = /^\/api\/v1\/work\/library\/files\/content\?(?:[^\s#]*&)?path=blf_[A-Za-z0-9]+(?:&[^\s#]*)?$/;

/**
 * Hub Library download links (what the Hub itself writes into delivered-file summaries) live under /api/v1 on the Hub;
 * in Habblaud the same route is reachable through the Maestro proxy. Returns the proxied URL, or undefined.
 */
export function libraryUrlFromHref(href: string, base: string): string | undefined {
  const raw = href.trim();
  if (!LIBRARY_CONTENT.test(raw)) return undefined;
  const proxied = base.replace(/\/+$/, '') + raw.slice('/api'.length);
  return /[?&]download=/.test(proxied) ? proxied : proxied + '&download=1';
}

function trimRoot(root: string): string {
  return root.replace(/\/+$/, '');
}

function insideRoots(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const r = trimRoot(root);
    return r.length > 1 && path.startsWith(r + '/');
  });
}

function hasDotDot(path: string): boolean {
  return path.split('/').includes('..');
}

function decode(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * Link target -> file path to download, or undefined when it is not a project file link.
 * Accepts: absolute paths under a root, same-origin URLs whose path is under a root, and project-relative paths.
 */
export function filePathFromHref(href: string, ctx: FileLinkContext): string | undefined {
  const raw = href.trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  let path = raw;
  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return undefined;
    }
    if (!ctx.origin || url.origin !== ctx.origin) return undefined;
    const decoded = decode(url.pathname);
    if (decoded === undefined) return undefined;
    path = decoded;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('#') || raw.startsWith('//')) {
    return undefined;
  } else {
    path = raw.split(/[?#]/)[0]!;
    const decoded = path.includes('%') ? decode(path) : path;
    if (decoded === undefined) return undefined;
    path = decoded;
  }
  if (!path || hasDotDot(path)) return undefined;
  if (path.startsWith('/')) return insideRoots(path, ctx.roots) ? path : undefined;
  return path.replace(/^\.\//, '') || undefined;
}

const CODE_PATH = /^[\w@%+=,.~-]+(?:\/[\w@%+=,.~ -]+)+\.[A-Za-z0-9]{1,8}$/;

/** Inline code that names a file: an absolute path under a root, or a project-relative path with a folder and extension. */
export function filePathFromCode(code: string, ctx: FileLinkContext): string | undefined {
  const text = code.trim();
  if (!text || hasDotDot(text)) return undefined;
  if (text.startsWith('/')) return /^\/[^\s]+\.[A-Za-z0-9]{1,8}$/.test(text) && insideRoots(text, ctx.roots) ? text : undefined;
  return CODE_PATH.test(text) ? text.replace(/^\.\//, '') : undefined;
}

export function baseName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

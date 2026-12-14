import { describe, expect, it } from 'vitest';
import { baseName, filePathFromCode, filePathFromHref, libraryUrlFromHref, projectFileUrl, type FileLinkContext } from './file-links';
import { parseInline, safeHref } from './markdown';

const ctx: FileLinkContext = {
  agentId: 'dev-maestro',
  roots: ['/mnt/storage/projects/dev-maestro'],
  base: '/api/maestro',
  origin: 'http://homeserver.tailc55275.ts.net:4747',
};

describe('project file links', () => {
  it('builds the proxy download URL with an encoded path', () => {
    expect(projectFileUrl('/api/maestro/', 'dev-maestro', 'tmp/a b&c.txt')).toBe(
      '/api/maestro/v1/agents/dev-maestro/project-files/content?path=tmp%2Fa%20b%26c.txt',
    );
  });

  it('accepts an absolute path under the project root', () => {
    const path = '/mnt/storage/projects/dev-maestro/workspaces/dev-maestro/hello-world.txt';
    expect(filePathFromHref(path, ctx)).toBe(path);
  });

  it('rewrites the broken form: the absolute host path glued onto the Habblaud origin', () => {
    const broken = 'http://homeserver.tailc55275.ts.net:4747/mnt/storage/projects/dev-maestro/workspaces/dev-maestro/hello-world.txt';
    expect(filePathFromHref(broken, ctx)).toBe('/mnt/storage/projects/dev-maestro/workspaces/dev-maestro/hello-world.txt');
  });

  it('leaves foreign origins, other projects, system paths and traversal alone', () => {
    expect(filePathFromHref('https://example.com/mnt/storage/projects/dev-maestro/a.txt', ctx)).toBeUndefined();
    expect(filePathFromHref('/mnt/storage/projects/other/a.txt', ctx)).toBeUndefined();
    expect(filePathFromHref('/mnt/storage/projects/dev-maestro-evil/a.txt', ctx)).toBeUndefined();
    expect(filePathFromHref('/etc/passwd', ctx)).toBeUndefined();
    expect(filePathFromHref('/mnt/storage/projects/dev-maestro/../other/a.txt', ctx)).toBeUndefined();
    expect(filePathFromHref('../secret.txt', ctx)).toBeUndefined();
    expect(filePathFromHref('mailto:a@b.co', ctx)).toBeUndefined();
    expect(filePathFromHref('#section', ctx)).toBeUndefined();
    expect(filePathFromHref('//evil.example/x.txt', ctx)).toBeUndefined();
  });

  it('accepts project-relative links', () => {
    expect(filePathFromHref('tmp/report.txt', ctx)).toBe('tmp/report.txt');
    expect(filePathFromHref('./tmp/report%20v2.txt', ctx)).toBe('tmp/report v2.txt');
  });

  it('turns inline code that names a file into a path, and only that', () => {
    expect(filePathFromCode('workspaces/dev-maestro/hello-world.txt', ctx)).toBe('workspaces/dev-maestro/hello-world.txt');
    expect(filePathFromCode('/mnt/storage/projects/dev-maestro/tmp/a.txt', ctx)).toBe('/mnt/storage/projects/dev-maestro/tmp/a.txt');
    expect(filePathFromCode('/mnt/storage/projects/other/a.txt', ctx)).toBeUndefined();
    expect(filePathFromCode('npm run build', ctx)).toBeUndefined();
    expect(filePathFromCode('hello-world.txt', ctx)).toBeUndefined();
    expect(filePathFromCode('src/', ctx)).toBeUndefined();
    expect(filePathFromCode('../x/y.txt', ctx)).toBeUndefined();
    expect(filePathFromCode('a/b.txt && rm -rf /', ctx)).toBeUndefined();
  });

  it('names the file by its last segment', () => {
    expect(baseName('/a/b/c.txt')).toBe('c.txt');
  });

  it('keeps relative markdown links parseable but never as javascript:', () => {
    expect(safeHref('tmp/a.txt')).toBe('tmp/a.txt');
    expect(safeHref('javascript:alert(1)')).toBeUndefined();
    expect(safeHref('../a.txt')).toBeUndefined();
    expect(parseInline('[Baixar](tmp/a.txt)')).toEqual([{ kind: 'link', text: 'Baixar', href: 'tmp/a.txt' }]);
  });

  it('maps Hub Library download links onto the proxy and rejects anything else', () => {
    expect(libraryUrlFromHref('/api/v1/work/library/files/content?path=blf_0123abcd&download=1', '/api/maestro')).toBe(
      '/api/maestro/v1/work/library/files/content?path=blf_0123abcd&download=1',
    );
    expect(libraryUrlFromHref('/api/v1/work/library/files/content?path=blf_0123abcd', '/api/maestro/')).toBe(
      '/api/maestro/v1/work/library/files/content?path=blf_0123abcd&download=1',
    );
    expect(libraryUrlFromHref('/api/v1/work/library/files/content?path=../../etc/passwd', '/api/maestro')).toBeUndefined();
    expect(libraryUrlFromHref('/api/v1/vault/secrets?path=blf_1', '/api/maestro')).toBeUndefined();
    expect(libraryUrlFromHref('https://evil.example/api/v1/work/library/files/content?path=blf_1', '/api/maestro')).toBeUndefined();
  });
});

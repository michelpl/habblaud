// OpenCode source configuration (parseOpenCodeConfig): enabled only with a URL, with an optional file or variable password.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseMaestroConfig, parseOpenCodeConfig } from './config';

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function passwordFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'habblaud-oc-'));
  dirs.push(dir);
  const file = join(dir, 'server-password');
  writeFileSync(file, content);
  return file;
}

describe('parseOpenCodeConfig', () => {
  it('stays disabled without HABBLAUD_OPENCODE_URL (without a warning)', () => {
    expect(parseOpenCodeConfig({})).toEqual({});
    expect(parseOpenCodeConfig({ HABBLAUD_OPENCODE_URL: '   ' })).toEqual({});
  });

  it('uses the URL origin without a trailing slash', () => {
    expect(parseOpenCodeConfig({ HABBLAUD_OPENCODE_URL: 'http://127.0.0.1:4096/' })).toEqual({ config: { url: 'http://127.0.0.1:4096' } });
  });

  it('reads the password file (trimming surrounding whitespace)', () => {
    const file = passwordFile('segredo-de-teste\n');
    const r = parseOpenCodeConfig({ HABBLAUD_OPENCODE_URL: 'http://127.0.0.1:4096', HABBLAUD_OPENCODE_PASSWORD_FILE: file });
    expect(r).toEqual({ config: { url: 'http://127.0.0.1:4096', password: 'segredo-de-teste' } });
  });

  it('uses the variable when no file exists, and gives the file priority', () => {
    const base = { HABBLAUD_OPENCODE_URL: 'http://127.0.0.1:4096' };
    expect(parseOpenCodeConfig({ ...base, HABBLAUD_OPENCODE_PASSWORD: ' pela-variavel ' })).toEqual({ config: { url: 'http://127.0.0.1:4096', password: 'pela-variavel' } });
    const file = passwordFile('pelo-arquivo');
    expect(parseOpenCodeConfig({ ...base, HABBLAUD_OPENCODE_PASSWORD: 'pela-variavel', HABBLAUD_OPENCODE_PASSWORD_FILE: file }).config?.password).toBe('pelo-arquivo');
  });

  it('omits the password when the server has no basic auth', () => {
    expect(parseOpenCodeConfig({ HABBLAUD_OPENCODE_URL: 'http://127.0.0.1:4096', HABBLAUD_OPENCODE_PASSWORD: '  ' })).toEqual({ config: { url: 'http://127.0.0.1:4096' } });
  });

  it('disables the source for an unreadable password file and warns without exposing the password', () => {
    const r = parseOpenCodeConfig({ HABBLAUD_OPENCODE_URL: 'http://127.0.0.1:4096', HABBLAUD_OPENCODE_PASSWORD_FILE: join(tmpdir(), 'habblaud-nao-existe', 'senha') });
    expect(r.config).toBeUndefined();
    expect(r.warning).toContain('HABBLAUD_OPENCODE_PASSWORD_FILE');
  });

  it('rejects URLs that are not just an origin (or are not HTTP)', () => {
    for (const url of ['não é url', 'ftp://127.0.0.1:4096', 'http://127.0.0.1:4096/api', 'http://127.0.0.1:4096?x=1', 'http://user:pw@127.0.0.1:4096']) {
      const r = parseOpenCodeConfig({ HABBLAUD_OPENCODE_URL: url });
      expect(r.config, url).toBeUndefined();
      expect(r.warning, url).toContain('HABBLAUD_OPENCODE_URL recusada');
    }
  });
});

describe('parseMaestroConfig', () => {
  it('uses the Hub service on the shared network in Docker', () => {
    expect(parseMaestroConfig({}, true)).toEqual({ config: { hubUrl: 'http://devmaestro-hub-api:8080' } });
  });

  it('stays disabled outside Docker without MAESTRO_HUB_URL', () => {
    expect(parseMaestroConfig({}, false)).toEqual({});
  });

  it('accepts only the Hub origin and warns for an invalid URL', () => {
    expect(parseMaestroConfig({ MAESTRO_HUB_URL: 'http://127.0.0.1:8080/' }, false)).toEqual({ config: { hubUrl: 'http://127.0.0.1:8080' } });
    for (const url of ['não é url', 'ftp://127.0.0.1:8080', 'http://127.0.0.1:8080/api', 'http://user:pw@127.0.0.1:8080']) {
      const r = parseMaestroConfig({ MAESTRO_HUB_URL: url }, false);
      expect(r.config, url).toBeUndefined();
      expect(r.warning, url).toContain('MAESTRO_HUB_URL');
    }
  });

  it('HABBLAUD_MAESTRO=0 disables even when the URL is set', () => {
    expect(parseMaestroConfig({ MAESTRO_HUB_URL: 'http://hub:8080', HABBLAUD_MAESTRO: '0' }, true)).toEqual({});
  });
});

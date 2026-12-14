import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown, safeHref } from './markdown';

describe('safeHref', () => {
  it('accepts web, mail and same-origin links', () => {
    expect(safeHref('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(safeHref('http://example.com')).toBe('http://example.com');
    expect(safeHref('mailto:dev@example.com')).toBe('mailto:dev@example.com');
    expect(safeHref('/api/v1/agents')).toBe('/api/v1/agents');
    expect(safeHref('#details')).toBe('#details');
  });

  it('rejects script, data and protocol-relative targets', () => {
    expect(safeHref('javascript:alert(1)')).toBeUndefined();
    expect(safeHref('data:text/html,<script>alert(1)</script>')).toBeUndefined();
    expect(safeHref('//evil.example')).toBeUndefined();
    expect(safeHref('https://exa mple.com')).toBeUndefined();
  });
});

describe('parseInline', () => {
  it('keeps bold, emphasis, inline code and links', () => {
    expect(parseInline('a **b** *c* `d` [e](https://f.example)')).toEqual([
      { kind: 'text', text: 'a ' },
      { kind: 'strong', text: 'b' },
      { kind: 'text', text: ' ' },
      { kind: 'em', text: 'c' },
      { kind: 'text', text: ' ' },
      { kind: 'code', text: 'd' },
      { kind: 'text', text: ' ' },
      { kind: 'link', text: 'e', href: 'https://f.example' },
    ]);
  });

  it('keeps an unsafe link verbatim as text', () => {
    expect(parseInline('[click](javascript:alert(1))')).toEqual([
      { kind: 'text', text: '[click](javascript:alert(1))' },
    ]);
  });

  it('leaves raw HTML as text', () => {
    expect(parseInline('<img src=x onerror=alert(1)>')).toEqual([
      { kind: 'text', text: '<img src=x onerror=alert(1)>' },
    ]);
  });
});

describe('parseMarkdown', () => {
  it('groups paragraphs, lists, headings and code fences', () => {
    const blocks = parseMarkdown([
      '## Title',
      '',
      'First line',
      'second line',
      '',
      '- one',
      '- two',
      '',
      '1. first',
      '2. second',
      '',
      '```ts',
      'const a = 1;',
      '```',
    ].join('\n'));
    expect(blocks.map((block) => block.kind)).toEqual(['heading', 'paragraph', 'list', 'list', 'code']);
    expect(blocks[0]).toMatchObject({ kind: 'heading', level: 2 });
    expect(blocks[1]).toMatchObject({ lines: [[{ kind: 'text', text: 'First line' }], [{ kind: 'text', text: 'second line' }]] });
    expect(blocks[2]).toMatchObject({ ordered: false });
    expect(blocks[3]).toMatchObject({ ordered: true });
    expect(blocks[4]).toEqual({ kind: 'code', language: 'ts', text: 'const a = 1;' });
  });

  it('supports quotes and no trailing newline', () => {
    const blocks = parseMarkdown('> quoted\n> lines');
    expect(blocks).toEqual([{ kind: 'quote', blocks: [{ kind: 'paragraph', lines: [[{ kind: 'text', text: 'quoted' }], [{ kind: 'text', text: 'lines' }]] }] }]);
  });
});

describe('plan step inline markdown', () => {
  it('turns backticks into code spans without literal backticks', () => {
    const inlines = parseInline('Create ' + '`tmp/healthcheck.sh`' + ' using Bash and ' + '`curl`' + '.');
    expect(inlines.filter((i) => i.kind === 'code').map((i) => i.text)).toEqual(['tmp/healthcheck.sh', 'curl']);
    expect(inlines.map((i) => i.text).join('')).toBe('Create tmp/healthcheck.sh using Bash and curl.');
    expect(inlines.some((i) => i.text.includes('`'))).toBe(false);
  });
});

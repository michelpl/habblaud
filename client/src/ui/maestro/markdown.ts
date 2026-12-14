// Restricted Markdown for dev-maestro chat messages. The Hub is the source of truth for the text; this module only
// turns that text into DOM nodes. Nothing is ever injected as HTML: every piece becomes a text node, and links are
// limited to safe schemes, so replies, plans and agent output cannot run scripts in the office page.
import { tr } from '../../../../shared/i18n';
import { h } from '../dom';
import { baseName, filePathFromCode, filePathFromHref, libraryUrlFromHref, projectFileUrl, type FileLinkContext } from './file-links';

export type MarkdownInline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'em'; text: string }
  | { kind: 'link'; text: string; href: string };

export type MarkdownBlock =
  | { kind: 'paragraph'; lines: MarkdownInline[][] }
  | { kind: 'heading'; level: 1 | 2 | 3; inlines: MarkdownInline[] }
  | { kind: 'code'; language?: string; text: string }
  | { kind: 'list'; ordered: boolean; items: MarkdownInline[][] }
  | { kind: 'quote'; blocks: MarkdownBlock[] };

/** Allowed link targets: http(s), mailto, and same-origin/relative paths. Everything else stays plain text. */
export function safeHref(raw: string): string | undefined {
  const href = raw.trim();
  if (!href || /[\u0000-\u001f\u007f\s]/.test(href)) return undefined;
  if (/^https?:\/\//i.test(href)) return href;
  if (/^mailto:[^\s]+@[^\s]+$/i.test(href)) return href;
  if (href.startsWith('/') && !href.startsWith('//')) return href;
  if (href.startsWith('#')) return href;
  // Project-relative file paths (resolved to a download link at render time, plain text when no agent context).
  if (/^[\w@%+=,.~-][^:?#]*$/.test(href) && !href.split('/').includes('..')) return href;
  return undefined;
}

/** Parses inline spans. Unsupported markup is kept verbatim as text, never dropped. */
export function parseInline(source: string): MarkdownInline[] {
  const out: MarkdownInline[] = [];
  let text = '';
  let index = 0;
  const flush = () => {
    if (text) out.push({ kind: 'text', text });
    text = '';
  };
  while (index < source.length) {
    const char = source[index]!;
    if (char === '`') {
      const end = source.indexOf('`', index + 1);
      if (end > index + 1) {
        flush();
        out.push({ kind: 'code', text: source.slice(index + 1, end) });
        index = end + 1;
        continue;
      }
    }
    if (char === '*' && source[index + 1] === '*') {
      const end = source.indexOf('**', index + 2);
      if (end > index + 2) {
        flush();
        out.push({ kind: 'strong', text: source.slice(index + 2, end) });
        index = end + 2;
        continue;
      }
    }
    if (char === '*') {
      const end = source.indexOf('*', index + 1);
      if (end > index + 1) {
        flush();
        out.push({ kind: 'em', text: source.slice(index + 1, end) });
        index = end + 1;
        continue;
      }
    }
    if (char === '[') {
      const labelEnd = source.indexOf(']', index + 1);
      if (labelEnd > index + 1 && source[labelEnd + 1] === '(') {
        const targetEnd = source.indexOf(')', labelEnd + 2);
        if (targetEnd > labelEnd + 2) {
          const href = safeHref(source.slice(labelEnd + 2, targetEnd));
          if (href) {
            flush();
            out.push({ kind: 'link', text: source.slice(index + 1, labelEnd), href });
          } else {
            text += source.slice(index, targetEnd + 1);
          }
          index = targetEnd + 1;
          continue;
        }
      }
    }
    text += char;
    index += 1;
  }
  flush();
  return out;
}

const FENCE = /^\s*```(\S*)\s*$/;
const HEADING = /^(#{1,3})\s+(.*)$/;
const BULLET = /^\s*[-*]\s+(?:.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(?:.*)$/;
const QUOTE = /^>\s?/;

/** Parses block structure (paragraphs, headings, code fences, lists and quotes). */
export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index]!)) {
        body.push(lines[index]!);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ kind: 'code', language: fence[1] || undefined, text: body.join('\n') });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({
        kind: 'heading',
        level: heading[1]!.length as 1 | 2 | 3,
        inlines: parseInline(heading[2]!),
      });
      index += 1;
      continue;
    }
    if (BULLET.test(line) || ORDERED.test(line)) {
      const ordered = ORDERED.test(line);
      const items: MarkdownInline[][] = [];
      while (index < lines.length) {
        const item = ordered ? /^\s*\d+[.)]\s+(.*)$/.exec(lines[index]!) : /^\s*[-*]\s+(.*)$/.exec(lines[index]!);
        if (!item) break;
        items.push(parseInline(item[1]!));
        index += 1;
      }
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index]!)) {
        inner.push(lines[index]!.replace(QUOTE, ''));
        index += 1;
      }
      blocks.push({ kind: 'quote', blocks: parseMarkdown(inner.join('\n')) });
      continue;
    }
    const paragraph = [line];
    index += 1;
    while (index < lines.length && startsParagraph(lines[index]!)) {
      paragraph.push(lines[index]!);
      index += 1;
    }
    blocks.push({ kind: 'paragraph', lines: paragraph.map(parseInline) });
  }
  return blocks;
}

function startsParagraph(line: string): boolean {
  if (!line.trim()) return false;
  return !FENCE.test(line) && !HEADING.test(line) && !BULLET.test(line) && !ORDERED.test(line) && !QUOTE.test(line);
}

function fileChip(label: string, path: string, ctx: FileLinkContext, code: boolean, href = projectFileUrl(ctx.base, ctx.agentId, path)): HTMLElement {
  const name = baseName(label || path);
  return h(
    'a',
    {
      class: code ? 'maestro-file maestro-file-code' : 'maestro-file',
      title: path,
      attrs: {
        href,
        target: '_blank',
        rel: 'noopener noreferrer',
        'aria-label': tr('Baixar {0}', [name]),
        'data-file-path': path,
      },
    },
    h('span', { class: 'maestro-file-icon', text: '\u2193', attrs: { 'aria-hidden': 'true' } }),
    h('span', { class: 'maestro-file-name', text: label }),
  );
}

function inlineNodes(inlines: readonly MarkdownInline[], files?: FileLinkContext): HTMLElement[] {
  return inlines.map((inline) => {
    switch (inline.kind) {
      case 'code': {
        const path = files ? filePathFromCode(inline.text, files) : undefined;
        if (files && path) return fileChip(baseName(path), path, files, true);
        return h('code', { class: 'maestro-md-code', text: inline.text });
      }
      case 'strong':
        return h('strong', { text: inline.text });
      case 'em':
        return h('em', { text: inline.text });
      case 'link': {
        const library = files ? libraryUrlFromHref(inline.href, files.base) : undefined;
        if (files && library) return fileChip(inline.text, inline.href, files, false, library);
        const path = files ? filePathFromHref(inline.href, files) : undefined;
        if (files && path) return fileChip(inline.text, path, files, false);
        // A relative target that is not a project file has nowhere to go: keep the label as text.
        if (!/^(https?:|mailto:|\/|#)/i.test(inline.href)) return h('span', { text: inline.text });
        return h('a', {
          class: 'maestro-md-link',
          text: inline.text,
          title: inline.href,
          attrs: { href: inline.href, target: '_blank', rel: 'noopener noreferrer' },
        });
      }
      default:
        return h('span', { text: inline.text });
    }
  });
}

function blockNode(block: MarkdownBlock, files?: FileLinkContext): HTMLElement {
  switch (block.kind) {
    case 'heading': {
      const element = document.createElement(`h${block.level}`);
      element.className = 'maestro-md-heading';
      element.append(...inlineNodes(block.inlines, files));
      return element;
    }
    case 'code': {
      const element = h('pre', { class: 'maestro-md-pre' });
      element.append(h('code', { class: 'maestro-md-block', text: block.text }));
      if (block.language) element.dataset.lang = block.language;
      return element;
    }
    case 'list': {
      const element = h(block.ordered ? 'ol' : 'ul', { class: 'maestro-md-list' });
      for (const item of block.items) element.append(h('li', {}, ...inlineNodes(item, files)));
      return element;
    }
    case 'quote':
      return h('blockquote', { class: 'maestro-md-quote' }, ...block.blocks.map((inner) => blockNode(inner, files)));
    default: {
      const element = h('div', { class: 'maestro-md-p' });
      block.lines.forEach((line, lineIndex) => {
        if (lineIndex > 0) element.append(h('br'));
        element.append(...inlineNodes(line, files));
      });
      return element;
    }
  }
}

/** Builds the safe DOM for a Markdown message. */
export function renderMarkdown(source: string, files?: FileLinkContext): HTMLElement {
  const root = h('div', { class: 'maestro-md' });
  for (const block of parseMarkdown(source)) root.append(blockNode(block, files));
  return root;
}

/** Safe inline Markdown (code, strong, em, links) for one line such as a plan step. */
export function renderInline(source: string, files?: FileLinkContext): HTMLElement[] {
  return inlineNodes(parseInline(source), files);
}

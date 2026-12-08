import { describe, expect, it } from 'vitest';

import { docToMarkdown } from './doc-markdown.js';

const text = (t: string, marks?: Array<{ type: string; attrs?: Record<string, unknown> }>) => ({
  type: 'text',
  text: t,
  ...(marks ? { marks } : {}),
});
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const doc = (...content: unknown[]) => ({ type: 'doc', content });

describe('docToMarkdown', () => {
  it('returns an empty string for a missing, malformed or empty document', () => {
    expect(docToMarkdown(null)).toBe('');
    expect(docToMarkdown('nope')).toBe('');
    expect(docToMarkdown({ type: 'doc' })).toBe('');
    expect(docToMarkdown(doc(p()))).toBe('');
  });

  it('renders headings, paragraphs and inline marks', () => {
    const md = docToMarkdown(
      doc(
        { type: 'heading', attrs: { level: 2 }, content: [text('Title')] },
        p(
          text('plain '),
          text('bold', [{ type: 'bold' }]),
          text(' '),
          text('link', [{ type: 'link', attrs: { href: 'https://example.com' } }]),
          text(' '),
          text('code', [{ type: 'code' }]),
        ),
      ),
    );
    expect(md).toBe('## Title\n\nplain **bold** [link](https://example.com) `code`\n');
  });

  it('renders bullet, ordered, nested and task lists', () => {
    const li = (...content: unknown[]) => ({ type: 'listItem', content });
    const md = docToMarkdown(
      doc(
        {
          type: 'bulletList',
          content: [li(p(text('a')), { type: 'bulletList', content: [li(p(text('a1')))] }), li(p(text('b')))],
        },
        { type: 'orderedList', attrs: { start: 3 }, content: [li(p(text('x'))), li(p(text('y')))] },
        {
          type: 'taskList',
          content: [
            { type: 'taskItem', attrs: { checked: true }, content: [p(text('done'))] },
            { type: 'taskItem', attrs: { checked: false }, content: [p(text('todo'))] },
          ],
        },
      ),
    );
    expect(md).toBe('- a\n    - a1\n- b\n\n3. x\n4. y\n\n- [x] done\n- [ ] todo\n');
  });

  it('renders code blocks, quotes, rules and tables', () => {
    const cell = (t: string) => ({ type: 'tableCell', content: [p(text(t))] });
    const md = docToMarkdown(
      doc(
        { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('const a = 1;')] },
        { type: 'blockquote', content: [p(text('quoted'))] },
        { type: 'horizontalRule' },
        {
          type: 'table',
          content: [
            { type: 'tableRow', content: [cell('h1'), cell('h2')] },
            { type: 'tableRow', content: [cell('a|b'), cell('c')] },
          ],
        },
      ),
    );
    expect(md).toBe(
      '```ts\nconst a = 1;\n```\n\n> quoted\n\n---\n\n| h1 | h2 |\n| --- | --- |\n| a\\|b | c |\n',
    );
  });

  it('keeps image links but never echoes a large data URL', () => {
    const big = `data:image/png;base64,${'A'.repeat(5000)}`;
    const md = docToMarkdown(
      doc(
        { type: 'image', attrs: { src: 'https://cdn.example/a.png', alt: 'shot' } },
        { type: 'image', attrs: { src: big, alt: 'inline' } },
      ),
    );
    expect(md).toContain('![shot](https://cdn.example/a.png)');
    expect(md).toContain('![inline](data-url-omitted:image/png:');
    expect(md).not.toContain('AAAA');
  });

  it('marks an editor-only block instead of dropping it, and keeps text of unknown wrappers', () => {
    const md = docToMarkdown(
      doc({ type: 'flowBlock', attrs: { doc: '{}' } }, { type: 'mystery', content: [p(text('inside'))] }),
    );
    expect(md).toBe('<!-- flowBlock block -->\n\ninside\n');
  });
});

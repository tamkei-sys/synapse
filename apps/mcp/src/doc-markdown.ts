/**
 * ProseMirror / TipTap JSON → Markdown, for reading a document body back over
 * MCP (`synapse_get_doc`).
 *
 * The body an agent reads is the `props.doc` snapshot that the sync server
 * persists after edits (ADR-0011: "the snapshot already holds the latest
 * body"), so no Yjs access is needed. The output is meant to be read by a
 * model and fed back into `synapse_set_doc` / `synapse_append_doc`, so it
 * mirrors the nodes those tools can write; editor-only nodes degrade to a
 * readable placeholder rather than being dropped silently.
 *
 * Mirrors apps/web/src/features/editor/markdown.ts (`tiptapJsonToMarkdown`),
 * which is typed against the editor and cannot be imported from Node.
 */

type PmNode = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
  content?: PmNode[];
};

/** Inline `data:` images can be megabytes; never echo them back to a model. */
const DATA_URL_MAX = 200;

export function docToMarkdown(doc: unknown): string {
  if (typeof doc !== 'object' || doc === null) return '';
  const blocks = (doc as PmNode).content;
  if (!Array.isArray(blocks)) return '';
  const body = blocks
    .map((node) => renderBlock(node, 0))
    .filter((block) => block.length > 0)
    .join('\n\n')
    .trim();
  return body.length > 0 ? `${body}\n` : '';
}

function attr(node: PmNode, name: string): string {
  const value = node.attrs?.[name];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function children(node: PmNode): PmNode[] {
  return Array.isArray(node.content) ? node.content : [];
}

function renderBlock(node: PmNode, depth: number): string {
  switch (node.type) {
    case 'paragraph':
      return renderInline(children(node));
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.['level'] ?? 1) || 1));
      return `${'#'.repeat(level)} ${renderInline(children(node))}`;
    }
    case 'bulletList':
      return children(node)
        .map((li) => renderListItem(li, depth, '- '))
        .join('\n');
    case 'orderedList': {
      const start = Number(node.attrs?.['start'] ?? 1) || 1;
      return children(node)
        .map((li, i) => renderListItem(li, depth, `${start + i}. `))
        .join('\n');
    }
    case 'taskList':
      return children(node)
        .map((li) => renderListItem(li, depth, li.attrs?.['checked'] === true ? '- [x] ' : '- [ ] '))
        .join('\n');
    case 'blockquote':
      return quote(children(node).map((c) => renderBlock(c, depth)).join('\n\n'));
    case 'codeBlock': {
      const body = children(node)
        .map((c) => c.text ?? '')
        .join('');
      return `\`\`\`${attr(node, 'language')}\n${body}\n\`\`\``;
    }
    case 'horizontalRule':
      return '---';
    case 'image':
      return `![${attr(node, 'alt')}](${safeUrl(attr(node, 'src'))})`;
    case 'table':
      return renderTable(node);
    case 'callout':
      return quote(
        `**[${attr(node, 'tone') || 'info'}]**\n${children(node)
          .map((c) => renderBlock(c, depth))
          .join('\n\n')}`,
      );
    case 'mathBlock':
      return `$$\n${attr(node, 'latex')}\n$$`;
    case 'mermaidBlock':
      return `\`\`\`mermaid\n${attr(node, 'code')}\n\`\`\``;
    case 'pageRef':
      return `[${attr(node, 'title') || 'page'}](/p/${attr(node, 'pageId')})`;
    case 'pbiRef':
    case 'sheetEmbed':
      return `[${node.type} ${attr(node, 'blockId')}](/b/${attr(node, 'blockId')})`;
    case 'embed':
      return `[embed](${safeUrl(attr(node, 'src'))})`;
    default: {
      // Unknown / editor-only node: keep whatever text it carries, and say
      // what it was when it carries none, so the reader knows it exists.
      const nested = children(node);
      const text = nested.some((c) => c.type === 'text' || c.type === 'hardBreak')
        ? renderInline(nested)
        : nested
            .map((c) => renderBlock(c, depth))
            .filter((b) => b.length > 0)
            .join('\n\n');
      return text.length > 0 ? text : `<!-- ${node.type ?? 'unknown'} block -->`;
    }
  }
}

function quote(body: string): string {
  return body
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

function renderListItem(li: PmNode, depth: number, prefix: string): string {
  const inner = children(li)
    .map((c, i) =>
      i === 0 && c.type === 'paragraph' ? renderInline(children(c)) : renderBlock(c, depth + 1),
    )
    .join('\n');
  const indent = '  '.repeat(depth);
  const [first, ...rest] = inner.split('\n');
  const tail = rest.length > 0 ? `\n${rest.map((l) => `${indent}  ${l}`).join('\n')}` : '';
  return `${indent}${prefix}${first ?? ''}${tail}`;
}

/** GFM table; a cell is flattened to one line (GFM cells cannot wrap). */
function renderTable(node: PmNode): string {
  const grid = children(node).map((row) =>
    children(row).map((cell) =>
      children(cell)
        .map((c) => renderInline(children(c)))
        .join(' ')
        .replace(/\n/g, ' ')
        .replace(/\|/g, '\\|')
        .trim(),
    ),
  );
  if (grid.length === 0) return '';
  const width = Math.max(...grid.map((r) => r.length));
  const pad = (row: string[]): string[] => [...row, ...Array<string>(width - row.length).fill('')];
  const line = (cells: string[]): string => `| ${cells.join(' | ')} |`;
  const [header = [], ...body] = grid;
  return [line(pad(header)), line(Array<string>(width).fill('---')), ...body.map((r) => line(pad(r)))].join(
    '\n',
  );
}

function renderInline(nodes: PmNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case 'text':
          return applyMarks(node.text ?? '', node.marks ?? []);
        case 'hardBreak':
          return '  \n';
        case 'image':
          return `![${attr(node, 'alt')}](${safeUrl(attr(node, 'src'))})`;
        case 'pageRef':
          return `[${attr(node, 'title') || 'page'}](/p/${attr(node, 'pageId')})`;
        case 'pbiRef':
          return `[pbiRef ${attr(node, 'blockId')}](/b/${attr(node, 'blockId')})`;
        case 'dateMention':
          return attr(node, 'date');
        case 'inlineMath':
          return `$${attr(node, 'latex')}$`;
        default:
          return renderInline(children(node));
      }
    })
    .join('');
}

function applyMarks(text: string, marks: NonNullable<PmNode['marks']>): string {
  let out = text;
  for (const mark of marks) {
    switch (mark.type) {
      case 'code':
        out = `\`${out}\``;
        break;
      case 'bold':
        out = `**${out}**`;
        break;
      case 'italic':
        out = `*${out}*`;
        break;
      case 'strike':
        out = `~~${out}~~`;
        break;
      case 'link': {
        const href = mark.attrs?.['href'];
        out = `[${out}](${safeUrl(typeof href === 'string' ? href : '')})`;
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function safeUrl(url: string): string {
  if (url.startsWith('data:') && url.length > DATA_URL_MAX) {
    const mime = /^data:([^;,]+)/.exec(url)?.[1] ?? 'unknown';
    return `data-url-omitted:${mime}:${url.length}-chars`;
  }
  return url;
}

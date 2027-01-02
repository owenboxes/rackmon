// Safe markdown rendering for command results (tables, code blocks, headings, lists). Reuses chat's splitBlocks; never renders raw HTML.
import {Fragment, type ReactNode} from 'react';
import {splitBlocks} from '../chat/logic.js';

export type MdBlock =
  | {kind: 'code'; text: string}
  | {kind: 'heading'; level: number; text: string}
  | {kind: 'table'; headers: string[]; rows: string[][]}
  | {kind: 'list'; items: string[]}
  | {kind: 'text'; text: string};

const splitRow = (line: string) =>
  line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());

const isTableSep = (line: string) => {
  if (!line.includes('|')) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
};

const isTableHeader = (line: string) => line.includes('|') && splitRow(line).some(Boolean);

/** Parses text into structured markdown blocks without executing or interpreting HTML. */
export function parseMarkdown(text: string): MdBlock[] {
  const out: MdBlock[] = [];
  for (const block of splitBlocks(text.replace(/\r\n/g, '\n'))) {
    if (block.code) {
      out.push({kind: 'code', text: block.text});
      continue;
    }
    const lines = block.text.split('\n');
    const buf: string[] = [];
    const flush = () => {
      const joined = buf.splice(0).join('\n').replace(/^\n+|\n+$/g, '');
      if (joined) out.push({kind: 'text', text: joined});
    };
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      // Pipe table: header line + separator line + body rows.
      if (i + 1 < lines.length && isTableHeader(line) && isTableSep(lines[i + 1]!)) {
        flush();
        const headers = splitRow(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
          const cells = splitRow(lines[i]!);
          while (cells.length < headers.length) cells.push('');
          rows.push(cells.slice(0, headers.length));
          i++;
        }
        out.push({kind: 'table', headers, rows});
        continue;
      }
      const heading = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
      if (heading) {
        flush();
        out.push({kind: 'heading', level: heading[1]!.length, text: heading[2]!});
        i++;
        continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        flush();
        const items: string[] = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
          items.push(lines[i]!.replace(/^\s*[-*]\s+/, '').trim());
          i++;
        }
        out.push({kind: 'list', items});
        continue;
      }
      buf.push(line);
      i++;
    }
    flush();
  }
  return out;
}

/** Safe inline spans (`code` and **bold** only). Any HTML tags remain literal text. */
function renderInline(text: string): ReactNode {
  const parts: ReactNode[] = [];
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let last = 0, match: RegExpExecArray | null, k = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    if (match[1] !== undefined) parts.push(<code key={k++}>{match[1]}</code>);
    else if (match[2] !== undefined) parts.push(<strong key={k++}>{match[2]}</strong>);
    last = pattern.lastIndex;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts.length === 1 ? parts[0] : parts.map((part, i) => <Fragment key={i}>{part}</Fragment>);
}

export function Markdown({text}: {text: string}) {
  const blocks = parseMarkdown(text);
  return <div className="rn-md-body">{blocks.map((block, i) => {
    if (block.kind === 'code') return <pre key={i} tabIndex={0}><code>{block.text}</code></pre>;
    if (block.kind === 'heading') return <div key={i} className="rn-md-h">{renderInline(block.text)}</div>;
    if (block.kind === 'list') return <ul key={i} className="rn-md-list">{block.items.map((item, j) => <li key={j}>{renderInline(item)}</li>)}</ul>;
    if (block.kind === 'table') return <div key={i} className="rn-md-table-wrap"><table className="rn-md-table">
      <thead><tr>{block.headers.map((head, j) => <th key={j}>{renderInline(head)}</th>)}</tr></thead>
      <tbody>{block.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{renderInline(cell)}</td>)}</tr>)}</tbody>
    </table></div>;
    return <div key={i} className="prewrap">{renderInline(block.text)}</div>;
  })}</div>;
}

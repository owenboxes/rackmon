// What was said. AI text is rendered as text, with fenced code in its own box; never as HTML.
import type {ChatItem} from '../../shared/workplace.js';
import {parseWorkHint} from '../../shared/work-hint.js';
import {useWords} from '../core/context.js';
import {splitBlocks} from './logic.js';
import {words} from './words.js';

type Tool = Extract<ChatItem, {role: 'tool'}>;
export function Messages({items, streaming = false}: {items: ChatItem[]; streaming?: boolean}) {
  const t = useWords(words), rows: (Exclude<ChatItem, Tool> | Tool[])[] = [];
  for (const item of items) {
    const last = rows.at(-1);
    if (item.role !== 'tool') rows.push(item);
    else if (Array.isArray(last)) last.push(item);
    else rows.push([item]);
  }
  let lastAssistant = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (!Array.isArray(row) && row.role === 'assistant') {lastAssistant = i; break;}
  }
  return <>{rows.map((item, i) => {
    if (Array.isArray(item)) return <details key={i} className="mute sm tools"><summary>{t.tools(item.length)}</summary>
      {item.map((tool, j) => <div key={j} className="prewrap">{tool.name} {tool.summary}</div>)}</details>;
    switch (item.role) {
      case 'user': return <div key={i} className="msg u prewrap">{item.text}</div>;
      case 'assistant': {
        const {text} = parseWorkHint(item.text, {streaming: streaming && i === lastAssistant});
        if (!text) return null;
        return <div key={i} className="msg">{splitBlocks(text).map((block, j) => block.code
          ? <pre key={j} tabIndex={0}><code>{block.text}</code></pre> : <div key={j} className="prewrap">{block.text}</div>)}</div>;
      }
      case 'system-note': return <div key={i} className="mute sm prewrap note-line">{item.text}</div>;
      case 'rotation': return <div key={i} className="rotation mute sm">{t.rotated(item.number)}
        {item.completed && <div>{t.completed(item.completed)}</div>}</div>;
      case 'result': return item.isError ? <div key={i} className="err sm">{t.failedReply}</div> : null;
    }
  })}</>;
}

// Ctrl+K: find a project, work or chat by name among what the app has read. No search on the server.
import {isApple} from '../core/shortcut.js';
import {useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent} from 'react';
import {createPortal} from 'react-dom';
import {useTopics} from '../chat/list.js';
import {words as chatWords} from '../chat/words.js';
import {useApp, useWords} from '../core/context.js';
import {search, type Hit} from '../core/works.js';
import {shellWords} from '../i18n/shell.js';
import {Icon} from './icons.js';
import {useWorks} from './use-works.js';

export function SearchButton() {
  const {openSearch} = useApp(), t = useWords(shellWords);
  return <button type="button" className="aw-find-open" onClick={openSearch}><Icon name="find" /><span>{t.find}</span><kbd>{isApple() ? '⌘K' : 'Ctrl K'}</kbd></button>;
}

export function Search({onClose}: {onClose(): void}) {
  const {navigate, projects, chats} = useApp(), t = useWords(shellWords), chat = useWords(chatWords), works = useWorks();
  const topics = useTopics(chats.items, 30);
  const [query, setQuery] = useState(''), [at, setAt] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null), list = useRef<HTMLUListElement>(null), id = useId();
  const hits = search(query, {projects: projects.items ?? [], works: works.data?.works ?? [],
    chats: (chats.items ?? []).map(c => ({id: c.id, title: c.customName ?? topics[c.id] ?? chat.untitled}))});
  const active = Math.min(at, Math.max(0, hits.length - 1));
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {list.current?.children[active]?.scrollIntoView({block: 'nearest'});}, [active]);
  const go = (hit: Hit) => {onClose(); navigate(hit.route);};
  function key(event: KeyboardEvent) {
    // A Korean syllable still being typed keeps its Enter.
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (hits.length) setAt((active + (event.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length);
    } else if (event.key === 'Enter' && hits[active]) {event.preventDefault(); go(hits[active]);}
  }
  return createPortal(<dialog ref={dialog} className="aw-find" aria-label={t.find} onCancel={event => {event.preventDefault(); onClose();}}
    onClick={event => {if (event.target === dialog.current) onClose();}}>
    <div>
      <input autoFocus role="combobox" aria-expanded="true" aria-controls={id} aria-activedescendant={hits[active] ? id + active : undefined}
        aria-label={t.findHint} placeholder={t.findHint} value={query} spellCheck={false} onKeyDown={key}
        onChange={event => {setQuery(event.target.value); setAt(0);}} />
      <ul id={id} ref={list} role="listbox" aria-label={t.found}>{hits.map((hit, i) =>
        <li key={hit.key} id={id + i} role="option" aria-selected={i === active} onMouseMove={() => setAt(i)} onClick={() => go(hit)}>
          <Icon name={hit.kind === 'project' ? 'folder' : hit.kind === 'chat' ? 'chat' : 'logo'} />
          <span className="aw-label">{hit.label}</span>
          <span className="mute sm">{hit.kind === 'work' ? hit.detail : hit.kind === 'chat' ? t.chat : t.project}</span>
        </li>)}</ul>
      {!hits.length && <div role="status" className="row mute">{t.nothing}</div>}
    </div>
  </dialog>, document.body);
}

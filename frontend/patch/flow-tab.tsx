// The Flow tab: the map of where work goes, and beside it (under it on a phone) the settings of the chosen box.
import {useEffect, useRef, useState} from 'react';
import type {PatchIssue} from '../../shared/patch.mjs';
import type {ModelSettingsView} from '../../shared/workplace.js';
import {modelLabel} from '../chat/logic.js';
import {useApp, useWords} from '../core/context.js';
import {AGENT_NAMES, parseFolders, type Draft} from '../team/logic.js';
import {Button} from '../ui/index.js';
import type {Models} from './classify-settings.js';
import {layoutFlow, readWay, wayId, type FlowBox} from './flow-layout.js';
import {FlowMap, PHONE_MEDIA, useMedia} from './flow-map.js';
import {destinationOf, FlowPanel, outOf, type Selection} from './flow-panel.js';
import {DIFFICULTY, removeModule, splitByDifficulty, type Wiring} from './logic.js';
import {explain, nodeName, words} from './words.js';

/** The box a broken rule is about. */
function issueNode(issue: PatchIssue, wiring: Wiring): string | undefined {
  const [area, n, part, b] = issue.path.split('.');
  if (area === 'modules') {
    const module = wiring.modules[Number(n)];
    const branch = part === 'branches' && module?.kind === 'classify' ? module.branches[Number(b)] : undefined;
    return branch ? wayId(module!.id, branch.id) : module?.id;
  }
  const cable = n === undefined ? undefined : wiring.cables[Number(n)];
  if (cable) return cable.out ? wayId(cable.from, cable.out) : cable.from;
  return wiring.modules.find(m => issue.message.startsWith(m.id))?.id;
}

export function FlowTab({draft, disabled, issues, models, onChange, onTop, openTeam}: {
  draft: Draft; disabled: boolean; issues: PatchIssue[]; models: Models & {catalog: ModelSettingsView['catalog']};
  onChange(patch: Wiring): void; onTop(top: Draft['top']): void; openTeam(key?: string): void;
}) {
  const t = useWords(words), {lang} = useApp(), phone = useMedia(PHONE_MEDIA);
  const wiring = draft.patch, teams = draft.teams.map(x => ({key: x.key, name: x.name})), keys = teams.map(x => x.key);
  const [chosen, setChosen] = useState<Selection | null>(null);
  // Counted up when a box is pressed with the keyboard, which takes the focus to its settings.
  const [entered, setEntered] = useState(0);
  const panel = useRef<HTMLElement>(null), tab = useRef<HTMLFieldSetElement>(null), from = useRef({box: '', node: ''});
  const name = (node: string) => nodeName(wiring, node, lang, id => teams.find(x => x.key === id)?.name);
  const flow = layoutFlow(wiring, keys), sorted = flow.rows.some(ways => ways.length > 0);
  const direct = draft.teams.find(x => parseFolders(x.folders).length > 0);
  // A saved sorting by difficulty only needs the goal again; a new one needs a team for the easy work.
  const kept = wiring.modules.some(m => m.id === DIFFICULTY), splittable = kept || !!direct && wiring.modules.length < 8;

  /** A team, branch or module can be removed while it is chosen; then nothing is. */
  function exists(node: string) {
    const way = readWay(node);
    if (way) {
      const module = wiring.modules.find(m => m.id === way.module);
      return module?.kind === 'classify' && (way.branch === 'unknown' || module.branches.some(b => b.id === way.branch));
    }
    return ['goal', 'coordinator', 'merge', 'result'].includes(node) || keys.includes(node) || wiring.modules.some(m => m.id === node);
  }
  const selection = chosen && exists(chosen.via ?? chosen.node) ? chosen : null;
  // A team chosen on a row follows the row: after another destination is picked, that one is marked.
  const to = selection?.via ? destinationOf(wiring, keys, outOf(selection.via)) : undefined;
  const marked = !selection?.via ? selection?.node : to && (keys.includes(to) || to === 'coordinator') ? to : selection.via;

  useEffect(() => {
    if (!entered) return;
    const field = phone ? null : panel.current?.querySelector<HTMLElement>('select, input, textarea');
    (field ?? panel.current?.querySelector<HTMLElement>('h3'))?.focus();
  }, [entered]);

  function press(box: FlowBox, keyboard: boolean) {
    from.current = {box: box.id, node: box.node};
    setChosen(box.kind === 'team' && box.way ? {node: box.node, via: box.way}
      : box.kind === 'pick' ? box.way ? {node: box.way, via: box.way} : {node: 'goal'} : {node: box.node});
    if (keyboard || phone) setEntered(n => n + 1);
  }
  function close() {
    const find = (attribute: string, value: string) => tab.current?.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(value)}"]`);
    (find('data-box', from.current.box) ?? find('data-node', from.current.node))?.focus();
    setChosen(null);
  }
  function split(keyboard: boolean) {
    const next = splitByDifficulty(wiring, direct?.key ?? '', lang);
    onChange(next);
    // On a phone the settings would cover the map that has just changed.
    if (phone) return;
    const module = next.modules.find(m => m.id === DIFFICULTY)!;
    const easy = wayId(DIFFICULTY, module.kind === 'classify' ? module.branches[0]!.id : 'unknown');
    from.current = {box: easy, node: easy};
    setChosen({node: easy});
    // The button is gone now, so the keyboard goes on in the settings that opened.
    if (keyboard) setEntered(n => n + 1);
  }
  function sorter(id: string) {
    const module = wiring.modules.find(m => m.id === id);
    if (module?.kind !== 'classify') return '';
    if (module.by.type === 'rule') return t.byWords;
    const {agent, model} = module.by, entry = models.catalog.find(c => c.provider === agent && c.modelId === model);
    return entry ? modelLabel(entry, '') : model?.replace(/^claude-/, '') ?? AGENT_NAMES[agent];
  }
  const bad = new Set(issues.map(issue => issueNode(issue, wiring)).filter((x): x is string => !!x));

  return <fieldset className={'fl-tab' + (selection ? ' open' : '')} disabled={disabled} ref={tab}>
    <div className="fl-main">
      {!sorted && <div className="fl-split">
        <Button kind="sec" disabled={!splittable} onClick={event => split(event.detail === 0)}>{t.split}</Button>
        <span className="mute sm">{direct || kept ? t.splitWhy : t.needsFolder}</span>
      </div>}
      <div className="fl-scroll"><FlowMap wiring={wiring} teams={teams} selected={marked} onSelect={press} bad={bad} sorter={sorter} /></div>
      {flow.unreached.length > 0 && <div className="fl-loose"><span className="note sm">{t.unreached}</span>
        {flow.unreached.map(key => <Button key={key} className="sm" data-node={key} onClick={() => {
          from.current = {box: '', node: key};
          setChosen({node: key});
        }}>{name(key)}</Button>)}</div>}
      {flow.unused.length > 0 && <div className="fl-loose"><span className="note sm">{t.unused}</span>
        {flow.unused.map(id => <Button key={id} kind="sec" className="sm" onClick={() => onChange(removeModule(wiring, id))}>
          {t.removeExtra(name(id))}</Button>)}</div>}
      {issues.length > 0 && <div className="fl-issues"><span className="sm">{t.issues}</span>
        {issues.map((issue, i) => {
          const node = issueNode(issue, wiring);
          return <button type="button" key={i} className="err sm" onClick={() => node && setChosen({node})}>
            <span role="alert">{explain(issue, wiring, lang, id => teams.find(x => x.key === id)?.name)}</span></button>;
        })}</div>}
    </div>
    {/* From an option, Escape belongs to the open dropdown: it closes that, not the panel. */}
    {(selection || !phone) && <aside ref={panel} className="fl-panel" aria-label={t.panel}
      onKeyDown={event => {if (event.key === 'Escape' && !(event.target instanceof HTMLOptionElement)) close();}}>
      {selection ? <div className="fl-fields" key={selection.via ?? selection.node}>
        <FlowPanel draft={draft} selection={selection} models={models} onChange={onChange} onTop={onTop} onGone={() => setChosen(null)} openTeam={openTeam}
          onClose={phone ? close : undefined} />
      </div> : <span className="mute sm">{t.panelEmpty}</span>}
    </aside>}
  </fieldset>;
}

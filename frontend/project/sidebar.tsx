// Right column of the project screen: team card and in-place editors for project settings, org limits/approvals, and usage.
import {useId, useState, type ReactNode} from 'react';
import {usesContainer, type AppOrg, type OrgView, type ProjectInfo, type ProjectPatch, type Roi} from '../../shared/app-api.js';
import type {Preset} from '../../shared/org.mjs';
import {ApiFailure, errorText} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import {common} from '../i18n/common.js';
import {Button, EditRow, Failed, FolderButton, Money, Select} from '../ui/index.js';
import {
  applyApprovalPreset,
  applyLimitDraft,
  folderLabel,
  formatCommandLine,
  limitSummary,
  parseCommandLine,
  readLimitDraft,
  roiTotal,
  type CommandError,
  type LimitDraft,
} from './logic.js';
import {presetLabel, words, type ProjectWords} from './words.js';

type Panel = 'instructions' | 'limits' | 'check' | 'setup' | 'approval' | 'folder';

function cmdErrorText(reason: CommandError, t: ProjectWords): string {
  const map: Record<CommandError, string> = {
    'unclosed-quote': t.cmdUnclosedQuote,
    'trailing-escape': t.cmdTrailingEscape,
    'invalid-char': t.cmdInvalidChar,
    'empty-arg': t.cmdEmptyArg,
    'too-many': t.cmdTooMany,
    'arg-too-long': t.cmdArgTooLong,
  };
  return map[reason];
}

/** Controlled version of EditRow so successful save closes the row while failures keep typed text open. */
function SettingRow({
  id,
  label,
  summary,
  summaryClass = 'mute sm',
  open,
  onToggle,
  children,
}: {
  id: Panel;
  label: string;
  summary?: ReactNode;
  summaryClass?: string;
  open: boolean;
  onToggle(): void;
  children: ReactNode;
}) {
  const shared = useWords(common), bodyId = useId();
  return <div data-setting={id}>
    <div className="row">
      <div className="prj-rowhead">
        <span className="prj-rowlabel">{label}</span>
        {summary && <span className={`${summaryClass} prj-clip`}>{summary}</span>}
      </div>
      <Button aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
        {open ? shared.close : shared.edit}
      </Button>
    </div>
    {open && <div className="edit" id={bodyId}>{children}</div>}
  </div>;
}

export function ProjectSidebar({
  project,
  orgView,
  orgError,
  roi,
  roiError,
  roiLoading,
  onReloadProject,
  onReloadOrg,
  onReloadRoi,
  onSaved,
}: {
  project: ProjectInfo;
  orgView: OrgView | undefined;
  orgError: unknown;
  roi: Roi | undefined;
  roiError: unknown;
  roiLoading: boolean;
  onReloadProject(): Promise<void>;
  onReloadOrg(): Promise<OrgView | undefined>;
  onReloadRoi(): Promise<void>;
  onSaved(message: string): void;
}) {
  const {api, lang, navigate} = useApp(), t = useWords(words), shared = useWords(common);
  const [open, setOpen] = useState<Panel | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Per-panel editable drafts; initialized when opening a row and preserved across errors/conflicts.
  const [instrDraft, setInstrDraft] = useState('');
  const [checkDraft, setCheckDraft] = useState('');
  const [setupDraft, setSetupDraft] = useState('');
  const [folderDraft, setFolderDraft] = useState('');
  const [limitInitial, setLimitInitial] = useState<LimitDraft>({teamsRunning: '', teams: {}});
  const [limitDraft, setLimitDraft] = useState<LimitDraft>({teamsRunning: '', teams: {}});
  const [presetDraft, setPresetDraft] = useState<Preset>('balanced');
  const [editRevision, setEditRevision] = useState<string | null>(null);

  const org = orgView?.org ?? null;
  const tenant = org?.tenants[0] ?? null;
  const containerTeams = tenant?.teams.filter(usesContainer) ?? [];
  const hostTeams = tenant?.teams.filter(team => !usesContainer(team)) ?? [];

  function toggle(panel: Panel) {
    setError(null);
    if (open === panel) {setOpen(null); return;}
    if (panel === 'instructions') setInstrDraft(project.instructions);
    if (panel === 'check') setCheckDraft(formatCommandLine(project.check));
    if (panel === 'setup') setSetupDraft(formatCommandLine(project.setup));
    if (panel === 'folder') setFolderDraft(project.rootCwd);
    if (panel === 'limits' && org) {
      const read = readLimitDraft(org);
      setLimitInitial(read);
      setLimitDraft(structuredClone(read));
      setEditRevision(orgView?.revision ?? null);
    }
    if (panel === 'approval' && tenant) {
      setPresetDraft(tenant.preset ?? 'balanced');
      setEditRevision(orgView?.revision ?? null);
    }
    setOpen(panel);
  }

  async function savePatch(patch: ProjectPatch) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.call('PATCH /api/projects/:id', {params: {id: project.id}, request: patch});
      await onReloadProject();
      setOpen(null);
      onSaved(t.saved);
    } catch (failure) {
      setError(`${errorText(failure, lang)} ${t.retryHint}`);
    } finally {
      setBusy(false);
    }
  }

  async function saveCommand(field: 'check' | 'setup', raw: string) {
    const parsed = parseCommandLine(raw);
    if (!parsed.ok) {setError(cmdErrorText(parsed.reason, t)); return;}
    await savePatch({[field]: parsed.args.length ? parsed.args : null});
  }

  async function saveOrg(buildNext: (base: AppOrg) => AppOrg | null) {
    if (busy || !org) return;
    const next = buildNext(org);
    if (!next) return;
    setBusy(true);
    setError(null);
    try {
      await api.call('PUT /api/projects/:id/org', {
        params: {id: project.id},
        request: {org: next, revision: editRevision},
      });
      await onReloadOrg();
      setOpen(null);
      onSaved(t.saved);
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.code === 'ORG_CONFLICT') {
        const fresh = await onReloadOrg();
        if (fresh) setEditRevision(fresh.revision);
        setError(t.orgConflictReloaded);
      } else {
        setError(`${errorText(failure, lang)} ${t.retryHint}`);
      }
    } finally {
      setBusy(false);
    }
  }

  function saveLimits() {
    void saveOrg(base => {
      const applied = applyLimitDraft(base, limitInitial, limitDraft);
      if (!applied.ok) {
        setError(applied.error.kind === 'positive-int' ? t.positiveIntError : t.positiveNumError);
        return null;
      }
      return applied.org;
    });
  }

  const limitsBrief = limitSummary(org, {
    none: t.limitsNotSet,
    usageOnly: t.limitsUsageOnly,
    perTaskUsd: t.limitsPerTaskUsd,
    perTaskTokens: t.limitsPerTaskTokens,
    teamsRunning: t.limitsTeamsRunning,
    perTeam: t.limitsPerTeam,
  });

  const approvalBrief = !tenant || tenant.teams.length === 0
    ? t.approvalNone
    : containerTeams.length === 0 && !hostTeams.some(team=>!!team.approvals)
      ? t.approvalNone
      : presetLabel(tenant.preset, t);

  const suggestedLine = project.suggestedCheck?.length ? formatCommandLine(project.suggestedCheck) : null;
  const folderBrief = project.git.state === 'missing'
    ? `${folderLabel(project.rootCwd)} (${t.missingTag})`
    : folderLabel(project.rootCwd);
  const total = roi ? roiTotal(roi) : null;

  return <aside className="prj-side">
    <div className="prj-tcard">
      <h2>{t.team}</h2>
      <p className="mute sm">
        {project.team.teams > 0
          ? t.teamSummary(project.team.teams, project.team.agents, project.team.containerTeams)
          : t.noTeamSummary}
      </p>
      {tenant && <div className="prj-teams">{tenant.teams.map(team => <div className="prj-team" key={team.id}>
        <span className="grow">{team.name}<span className={usesContainer(team) ? 'prj-team-kind mute sm' : 'prj-team-kind note sm'}>
          {usesContainer(team) ? t.containerTeam : t.hostTeam}</span></span>
        <span className="mute sm">{t.agentCount(team.members.length + (team.coordinator ? 1 : 0))}</span>
      </div>)}</div>}
      {orgError !== undefined && <Failed error={orgError} retry={() => void onReloadOrg()} />}
      <Button kind={project.team.teams > 0 ? 'sec' : 'pri'} onClick={() => navigate({view: 'build', project: project.id})}>
        {t.setupTeam}
      </Button>
    </div>

    <div className="list">
      <SettingRow
        id="instructions"
        label={t.instructions}
        summary={project.instructions.trim() || undefined}
        open={open === 'instructions'}
        onToggle={() => toggle('instructions')}
      >
        <textarea
          rows={3}
          aria-label={t.instructions}
          placeholder={t.instructionsPlaceholder}
          value={instrDraft}
          onChange={event => setInstrDraft(event.target.value)}
        />
        {error && <div role="alert" className="err sm">{error}</div>}
        <Button kind="sec" className="prj-save" disabled={busy} onClick={() => void savePatch({instructions: instrDraft})}>{shared.save}</Button>
      </SettingRow>

      <SettingRow
        id="limits"
        label={t.limits}
        summary={limitsBrief}
        open={open === 'limits'}
        onToggle={() => toggle('limits')}
      >
        {!tenant || tenant.teams.length === 0 ? (
          <div className="mute sm">{t.limitsNoTeam}</div>
        ) : <>
          <label className="prj-field sm">
            <span>{t.teamsRunningLabel}</span>
            <input
              inputMode="numeric"
              placeholder={t.leaveBlankDefault}
              value={limitDraft.teamsRunning}
              onChange={event => setLimitDraft(old => ({...old, teamsRunning: event.target.value}))}
            />
          </label>
          {tenant.teams.map(team => {
            const values = limitDraft.teams[team.id] ?? {usdPerTask: '', tokensPerTask: ''};
            const update = (key: 'usdPerTask' | 'tokensPerTask', value: string) =>
              setLimitDraft(old => ({...old, teams: {...old.teams, [team.id]: {...values, [key]: value}}}));
            const hasOpenCode = team.members.some(m => m.agent === 'opencode');
            const hasCopilot = team.members.some(m => m.agent === 'copilot');
            return <div key={team.id} className="prj-team-box">
              {tenant.teams.length > 1 && <b className="sm">{team.name}</b>}
              <label className="prj-field sm">
                <span>{tenant.teams.length > 1 ? `${team.name} · ${t.usdPerTaskLabel}` : t.usdPerTaskLabel}</span>
                <input
                  inputMode="decimal"
                  placeholder={t.leaveBlankDefault}
                  value={values.usdPerTask}
                  onChange={event => update('usdPerTask', event.target.value)}
                />
              </label>
              <label className="prj-field sm">
                <span>{tenant.teams.length > 1 ? `${team.name} · ${t.tokensPerTaskLabel}` : t.tokensPerTaskLabel}</span>
                <input
                  inputMode="numeric"
                  placeholder={t.leaveBlankDefault}
                  value={values.tokensPerTask}
                  onChange={event => update('tokensPerTask', event.target.value)}
                />
              </label>
              {hasOpenCode && <div className="mute sm">{t.limitsOpenCodeNote}</div>}
              {hasCopilot && <div className="mute sm">{t.limitsCopilotNote}</div>}
            </div>;
          })}
          {hostTeams.length > 0 && <div className="mute sm">{t.limitsHostNote}</div>}
          {error && <div role="alert" className="err sm">{error}</div>}
          <Button kind="sec" className="prj-save" disabled={busy} onClick={saveLimits}>{shared.save}</Button>
        </>}
      </SettingRow>

      <SettingRow
        id="check"
        label={t.check}
        summary={project.check ? formatCommandLine(project.check) : t.checkNone}
        summaryClass={project.check ? 'mute sm' : 'note sm'}
        open={open === 'check'}
        onToggle={() => toggle('check')}
      >
        <input
          aria-label={t.check}
          placeholder={t.checkPlaceholder}
          spellCheck={false}
          value={checkDraft}
          onChange={event => setCheckDraft(event.target.value)}
        />
        {suggestedLine && <Button
          kind="sec"
          className="sm prj-suggest"
          title={suggestedLine}
          onClick={() => {setCheckDraft(suggestedLine); setError(null);}}
        >{t.useSuggestion(suggestedLine)}</Button>}
        <div className="mute sm">{t.checkEmptyHint}</div>
        {error && <div role="alert" className="err sm">{error}</div>}
        <Button kind="sec" className="prj-save" disabled={busy} onClick={() => void saveCommand('check', checkDraft)}>{shared.save}</Button>
      </SettingRow>

      <SettingRow
        id="setup"
        label={t.setup}
        summary={project.setup ? formatCommandLine(project.setup) : t.setupNone}
        open={open === 'setup'}
        onToggle={() => toggle('setup')}
      >
        <input
          aria-label={t.setup}
          placeholder={t.setupPlaceholder}
          spellCheck={false}
          value={setupDraft}
          onChange={event => setSetupDraft(event.target.value)}
        />
        <div className="mute sm">{t.setupHint}</div>
        {error && <div role="alert" className="err sm">{error}</div>}
        <Button kind="sec" className="prj-save" disabled={busy} onClick={() => void saveCommand('setup', setupDraft)}>{shared.save}</Button>
      </SettingRow>

      <SettingRow
        id="approval"
        label={t.approval}
        summary={approvalBrief}
        open={open === 'approval'}
        onToggle={() => toggle('approval')}
      >
        {!tenant || tenant.teams.length === 0 ? (
          <div className="mute sm">{t.approvalNoTeam}</div>
        ) : <>
          {hostTeams.map(team=><label key={team.id} className="prj-field sm"><span>{team.name} · {t.approval}</span><input type="checkbox" checked={!!team.approvals} onChange={event=>{const enabled=event.target.checked;void saveOrg(base=>{const next=structuredClone(base),saved=next.tenants[0]?.teams.find(t=>t.id===team.id);if(saved){if(enabled)saved.approvals={};else delete saved.approvals;}return next;});}} /></label>)}
          <Select
            label={t.approval}
            value={presetDraft}
            onChange={value => setPresetDraft(value as Preset)}
            options={[
              {value: 'strict', label: t.presetStrict},
              {value: 'balanced', label: t.presetBalanced},
              {value: 'autonomous', label: t.presetAutonomous},
            ]}
          />
          <div className="mute sm">{t.approvalContainerNote}</div>
          {hostTeams.length>0&&<div className="mute sm">{t.approvalHostOnly}</div>}
          {error && <div role="alert" className="err sm">{error}</div>}
          <Button kind="sec" className="prj-save" disabled={busy} onClick={() => void saveOrg(base => applyApprovalPreset(base, presetDraft))}>
            {shared.save}
          </Button>
        </>}
      </SettingRow>

      <SettingRow
        id="folder"
        label={t.folder}
        summary={folderBrief}
        summaryClass={project.git.state === 'missing' ? 'err sm' : 'mute sm'}
        open={open === 'folder'}
        onToggle={() => toggle('folder')}
      >
        <input
          aria-label={t.folder}
          spellCheck={false}
          value={folderDraft}
          onChange={event => setFolderDraft(event.target.value)}
        />
        <FolderButton start={project.rootCwd} picked={path => {setFolderDraft(path); setError(null);}} />
        <div className="mute sm">{shared.folderHint}</div>
        {error && <div role="alert" className="err sm">{error}</div>}
        <Button kind="sec" className="prj-save" disabled={busy || !folderDraft.trim()} onClick={() => void savePatch({rootCwd: folderDraft.trim()})}>
          {shared.save}
        </Button>
      </SettingRow>

      <div data-setting="usage">
        <EditRow
          label={t.usage}
          action={shared.view}
          summary={total ? <Money usd={total.usd} partial={total.partial} /> : roiLoading ? '…' : '—'}
        >
          {roiError !== undefined && <Failed error={roiError} retry={() => void onReloadRoi()} />}
          {roi && (roi.samples === 0 && (total?.usd ?? 0) === 0 ? (
            <div className="mute sm">{t.usageEmpty}</div>
          ) : (
            <div className="prj-usage sm">
              <div className="prj-usage-row">
                <span>{t.usageTasks(roi.samples)}</span>
                {roi.success.rate !== null && <span>{t.usageSuccessRate(Math.round(roi.success.rate * 100))}</span>}
              </div>
              {roi.firstPass.rate !== null && (
                <div className="prj-usage-row mute">
                  <span>{t.usageFirstPass(Math.round(roi.firstPass.rate * 100))}</span>
                </div>
              )}
              <div className="prj-usage-row">
                <span className="mute">{t.usagePerSuccess}</span>
                <span>
                  {roi.costPerSuccess !== null
                    ? <Money usd={roi.costPerSuccess} partial={total?.partial} />
                    : t.usageNotEnough}
                </span>
              </div>
              <div className="mute">{t.usageCostNote}</div>
            </div>
          ))}
        </EditRow>
      </div>
    </div>
  </aside>;
}

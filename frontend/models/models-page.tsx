// Local open models screen (docs/specs/more-agents.md 2.3, docs/design/model-screen.html).
import {useCallback, useEffect, useId, useRef, useState} from 'react';
import type {Fit, ModelRow, ModelsView, ModelUse} from '../../shared/models.js';
import {ApiFailure, errorText} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import {common} from '../i18n/common.js';
import {Button, Failed, Modal, Select} from '../ui/index.js';
import {
  canCustomDownload, downloadPercent, effectiveBytes, effectiveContext, effectiveTools, effectiveVision,
  failedMostCoding, filterAndSort, formatBytes, formatContext, formatCount, formatDurationLeft, formatLikes,
  formatReleaseShort, gpuSummary, isDownloaded, memoryBreakdown, needsPolling, ollamaState, type SortOrder, type UseFilter,
} from './logic.js';
import {OLLAMA_DOWNLOAD_URL, words} from './words.js';
import {OllamaSetup} from '../setup/setup.js';

type DeleteState = {row: ModelRow; inUse: {teams: {project: string; team: string}[]; reason: string} | null};

export function ModelsPage() {
  const {api, lang} = useApp(), t = useWords(words), shared = useWords(common);
  const [view, setView] = useState<ModelsView | undefined>(undefined);
  const [loadError, setLoadError] = useState<unknown>(undefined);
  const [query, setQuery] = useState('');
  const [useFilter, setUseFilter] = useState<UseFilter>('all');
  const [visionOnly, setVisionOnly] = useState(false);
  const [sort, setSort] = useState<SortOrder>('fit');
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [actionErrors, setActionErrors] = useState<Record<string, unknown>>({});
  const [customError, setCustomError] = useState<unknown>(undefined);
  const [deleting, setDeleting] = useState<DeleteState | null>(null);
  const inFlight = useRef(false), mounted = useRef(true), turnRef = useRef(0);

  const load = useCallback(async (force = false): Promise<ModelsView | undefined> => {
    if (inFlight.current && !force) return undefined;
    inFlight.current = true;
    const turn = ++turnRef.current;
    try {
      const next = await api.call('GET /api/models');
      if (mounted.current && turn === turnRef.current) {
        setView(next);
        setLoadError(undefined);
      }
      return next;
    } catch (error) {
      if (mounted.current && turn === turnRef.current) setLoadError(error);
      return undefined;
    } finally {
      inFlight.current = false;
    }
  }, [api]);

  useEffect(() => {
    mounted.current = true;
    void load(true);
    const onFocus = () => {if (document.visibilityState === 'visible') void load();};
    const onVisibility = () => {if (document.visibilityState === 'visible') void load();};
    addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mounted.current = false;
      removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [load]);

  const polling = needsPolling(view);
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 1000);
    return () => clearInterval(timer);
  }, [polling, load]);

  async function runAction(key: string, fn: () => Promise<unknown>) {
    setBusy(old => ({...old, [key]: true}));
    setActionErrors(old => ({...old, [key]: undefined}));
    try {
      await fn();
      await load(true);
    } catch (error) {
      if (mounted.current) setActionErrors(old => ({...old, [key]: error}));
    } finally {
      if (mounted.current) setBusy(old => ({...old, [key]: false}));
    }
  }

  const startDownload = (model: string, key = `ollama:${model}`) =>
    void runAction(key, () => api.call('POST /api/models/download', {request: {model}}));
  const stopDownload = (model: string, key = `ollama:${model}`) =>
    void runAction(key, () => api.call('POST /api/models/download/stop', {request: {model}}));
  const runTest = (model: string, key = `ollama:${model}`) =>
    void runAction(key, () => api.call('POST /api/models/test', {request: {model}}));

  async function startCustomDownload(name: string) {
    setCustomError(undefined);
    setBusy(old => ({...old, __custom: true}));
    try {
      await api.call('POST /api/models/download', {request: {model: name}});
      await load(true);
    } catch (error) {
      if (mounted.current) setCustomError(error);
    } finally {
      if (mounted.current) setBusy(old => ({...old, __custom: false}));
    }
  }

  async function confirmDelete(confirmed: boolean) {
    if (!deleting) return;
    const target = deleting.row;
    try {
      await api.call('POST /api/models/delete', {request: confirmed ? {model: target.id, confirmed: true} : {model: target.id}});
      setDeleting(null);
      await load(true);
    } catch (error) {
      if (!confirmed && error instanceof ApiFailure && error.code === 'IN_USE') {
        const fresh = await load(true);
        const latestRow = fresh?.models.find(m => m.server === target.server && m.id === target.id) ?? target;
        setDeleting({row: latestRow, inUse: {teams: latestRow.usedBy, reason: errorText(error, lang)}});
        return;
      }
      throw error;
    }
  }

  const fitText = (fit: Fit) => fit === 'good' ? t.fitGood : fit === 'fair' ? t.fitFair
    : fit === 'slow' ? t.fitSlow : fit === 'hard' ? t.fitHard : t.fitUnknown;
  const useText = (use: ModelUse) => use === 'chat' ? t.useChat : use === 'summary' ? t.useSummary : t.useCoding;

  if (!view && loadError === undefined) return <section className="md-page" data-screen="models">
    <div className="md-head"><h1>{t.title}</h1><p className="mute">{t.intro}</p></div>
    <div role="status" className="mute sm">{shared.loading}</div>
  </section>;

  if (!view) return <section className="md-page" data-screen="models">
    <div className="md-head"><h1>{t.title}</h1><p className="mute">{t.intro}</p></div>
    <Failed error={loadError} retry={() => void load(true)} />
  </section>;

  const oState = ollamaState(view);
  const lmReady = view.servers.some(s => s.id === 'lmstudio' && s.state === 'ready');
  const serverLabel = oState === 'unknown' ? t.unknown : [
    oState === 'ready' ? t.ollamaReady : oState === 'stopped' ? t.ollamaStopped : t.ollamaMissing,
    ...(lmReady ? [t.lmStudioReady] : []),
  ].join(' · ');
  const gpuLabel = gpuSummary(view.pc.gpu, t);
  const memLabel = view.pc.memory > 0 ? formatBytes(view.pc.memory, t.unknown) : t.unknown;
  const diskLabel = view.pc.diskFree !== null ? formatBytes(view.pc.diskFree, t.unknown) : t.unknown;

  const downloaded = view.models.filter(isDownloaded);
  const downloadedBytes = downloaded.reduce((sum, r) => sum + (r.installed?.bytes ?? 0), 0);
  const filtered = filterAndSort(view.models, {query, use: useFilter, vision: visionOnly, sort});
  const customName = canCustomDownload(view.models, query);

  const actionsOf = (row: ModelRow) => {
    const key = `${row.server}:${row.id}`;
    return <ModelActions row={row} ollama={oState} busy={!!busy[key]} error={actionErrors[key]}
      onDownload={() => startDownload(row.id, key)} onStop={() => stopDownload(row.id, key)}
      onTest={() => runTest(row.id, key)} onDelete={() => setDeleting({row, inUse: null})} />;
  };

  return <section className="md-page" data-screen="models">
    <div className="md-head">
      <h1>{t.title}</h1>
      <p className="mute">{t.intro}</p>
    </div>

    {loadError !== undefined && <Failed error={loadError} retry={() => void load(true)} />}

    <div className="md-pc" aria-label={t.gpu}>
      <div><span className="mute sm">{t.gpu}</span><b>{gpuLabel}</b></div>
      <div><span className="mute sm">{t.memory}</span><b>{memLabel}</b></div>
      <div><span className="mute sm">{t.diskFree}</span><b>{diskLabel}</b></div>
      <div><span className="mute sm">{t.server}</span><b>{serverLabel}</b></div>
    </div>

    {oState === 'missing' && <div className="md-notice" role="region" aria-label={t.missingTitle}>
      <h3>{t.missingTitle}</h3>
      <p className="mute">{t.missingBody}</p>
      <div className="md-act">
        <OllamaSetup done={() => void load(true)} page={{label: t.openInstall, url: OLLAMA_DOWNLOAD_URL}} />
        <Button kind="sec" onClick={() => void load(true)}>{t.checkAgain}</Button>
      </div>
    </div>}

    {oState === 'stopped' && <div className="md-notice" role="region" aria-label={t.stoppedTitle}>
      <h3>{t.stoppedTitle}</h3>
      <p className="mute">{t.stoppedBody}</p>
      <div className="md-act">
        <Button kind="pri" onClick={() => void load(true)}>{t.checkAgain}</Button>
      </div>
    </div>}

    {view.recommended.length > 0 && <div className="md-sect" data-section="recommended">
      <h2>{t.recommended}</h2>
      <div className="md-rec">
        {view.recommended.map(rec => {
          const row = rec.model ? view.models.find(m => m.id === rec.model) : undefined;
          if (!row) return <div key={rec.use} className="md-card">
            <span className="mute sm">{useText(rec.use)}</span>
            <h3>{t.noRecommendation}</h3>
            <p className="mute sm">{rec.why[lang]}</p>
          </div>;
          const vision = effectiveVision(row);
          const meta = [row.info?.maker, row.info ? formatReleaseShort(row.info.released, lang) : null,
            vision === null ? null : vision ? t.textAndImage : t.textOnly].filter(Boolean).join(' · ');
          return <div key={rec.use} className="md-card">
            <span className="mute sm">{useText(rec.use)}</span>
            <h3>{row.id}</h3>
            {meta && <span className="mute sm">{meta}</span>}
            {(row.info?.downloads || row.info?.likes) && <Popularity downloads={row.info?.downloads ?? null} likes={row.info?.likes ?? null} />}
            <FitBadge fit={row.fit} label={fitText(row.fit)} />
            <p className="mute sm">{rec.why[lang]}</p>
            {actionsOf(row)}
          </div>;
        })}
      </div>
    </div>}

    {downloaded.length > 0 && <div className="md-sect" data-section="downloaded">
      <h2>{t.downloadedHeading(formatBytes(downloadedBytes, t.unknown))}</h2>
      <div className="md-list">
        {downloaded.map(row => {
          const key = `${row.server}:${row.id}`;
          const teams = row.usedBy.map(u => `${u.project} / ${u.team}`).join(', ');
          return <div key={key} className="md-dl-row" data-downloaded={key}>
            <div className="md-dl-info">
              <span className="md-dl-name">{row.id}</span>
              {row.server === 'lmstudio'
                ? <span className="mute sm">{t.lmStudioReadOnly}</span>
                : <span className="mute sm">{teams ? t.usedBy(teams) : t.noTeamUsing}</span>}
            </div>
            {row.server === 'lmstudio'
              ? <span className="mute sm">{formatBytes(row.installed?.bytes, t.unknown)}</span>
              : actionsOf(row)}
          </div>;
        })}
      </div>
    </div>}

    <div className="md-sect" data-section="all">
      <h2>{t.allModels}</h2>
      <div className="md-filters">
        <input type="search" aria-label={t.searchLabel} placeholder={t.searchPlaceholder}
          value={query} onChange={event => {setQuery(event.target.value); setCustomError(undefined);}} />
        {(['all', 'chat', 'summary', 'coding'] as const).map(use =>
          <Button key={use} kind="sec" aria-pressed={useFilter === use} onClick={() => setUseFilter(use)}>
            {use === 'all' ? t.useAll : useText(use)}
          </Button>)}
        <Button kind="sec" aria-pressed={visionOnly} onClick={() => setVisionOnly(v => !v)}>{t.visionFilter}</Button>
        <Select label={t.sortLabel} value={sort} onChange={value => setSort(value as SortOrder)} options={[
          {value: 'fit', label: t.sortFit},
          {value: 'downloads', label: t.sortDownloads},
          {value: 'likes', label: t.sortLikes},
          {value: 'newest', label: t.sortNewest},
        ]} />
      </div>

      <div className="md-list md-all-list">
        {filtered.length > 0 && <div className="md-cols" aria-hidden="true">
          <span>{t.colModel}</span>
          <span>{t.colUse}</span>
          <span title={t.colInputTip}>{t.colInput}</span>
          <span title={t.colReleasedTip}>{t.colReleased}</span>
          <span title={t.colSizeTip}>{t.colSize}</span>
          <span title={t.colPopularityTip}>{t.colPopularity}</span>
          <span title={view.pc.gpu?.shared ? t.colFitTipShared : t.colFitTip}>{t.colFit}</span>
        </div>}
        {filtered.map(row => {
          const key = `${row.server}:${row.id}`;
          return <ModelListRow key={key} row={row} view={view} open={openKey === key}
            onToggle={() => setOpenKey(old => old === key ? null : key)}
            fitText={fitText} useText={useText} actions={actionsOf(row)} />;
        })}
        {filtered.length === 0 && !customName && <div className="md-custom mute sm">{t.noMatches}</div>}
        {filtered.length === 0 && customName && <div className="md-custom">
          <span className="mute sm">{t.customPrompt}</span>
          {oState === 'ready'
            ? <Button kind="sec" disabled={!!busy.__custom} onClick={() => void startCustomDownload(customName)}>{t.customDownload}</Button>
            : <span className="mute sm">{oState === 'stopped' ? t.startNeeded : t.installNeeded}</span>}
          {customError !== undefined && <div role="alert" className="err sm">{errorText(customError, lang)}</div>}
        </div>}
      </div>
    </div>

    {deleting && <DeleteModal state={deleting} onConfirm={confirmDelete} onClose={() => setDeleting(null)} />}
  </section>;
}

function FitBadge({fit, label}: {fit: Fit; label: string}) {
  return <span className={`md-fit ${fit}`}>{label}</span>;
}

function Popularity({downloads, likes, keepColumn = false, narrowLabels = false}: {
  downloads: {count: number; readAt: string} | null;
  likes: {count: number; readAt: string} | null;
  keepColumn?: boolean;
  narrowLabels?: boolean;
}) {
  const {lang} = useApp(), t = useWords(words);
  if (!downloads && !likes) return keepColumn ? <span className="md-pop empty" aria-hidden="true" /> : null;
  const both = !!downloads && !!likes;
  return <span className={'md-pop' + (both ? '' : ' one')}>
    {downloads && <span title={t.ollamaDownloads} data-stat="downloads">
      <span className="hidden-text">{narrowLabels ? ', ' : ''}{t.ollamaDownloads} </span>
      <span aria-hidden="true">↓ </span>
      {narrowLabels && <span className="md-nw-k" aria-hidden="true">{t.colDownloadsShort} </span>}
      {formatCount(downloads.count, lang)}
    </span>}
    {likes && <span title={t.hfLikes} data-stat="likes">
      <span className="hidden-text">{narrowLabels ? ', ' : ''}{t.hfLikes} </span>
      <span aria-hidden="true">♥ </span>
      {narrowLabels && <span className="md-nw-k" aria-hidden="true">{t.colLikesShort} </span>}
      {formatLikes(likes.count, lang)}
    </span>}
  </span>;
}

function ModelListRow({row, view, open, onToggle, fitText, useText, actions}: {
  row: ModelRow; view: ModelsView; open: boolean; onToggle(): void;
  fitText(fit: Fit): string; useText(use: ModelUse): string; actions: React.ReactNode;
}) {
  const {lang} = useApp(), t = useWords(words), detailsId = useId();
  const vision = effectiveVision(row), tools = effectiveTools(row);
  const bytes = effectiveBytes(row), context = effectiveContext(row);
  const downloads = row.info?.downloads ?? null, likes = row.info?.likes ?? null;
  const maker = row.info?.maker ?? (row.server === 'lmstudio' ? 'LM Studio' : t.noData);
  const releaseShort = row.info ? formatReleaseShort(row.info.released, lang) : null;
  const memory = memoryBreakdown(row, view.pc);
  const warnCoding = failedMostCoding(row);

  return <div className="md-row" data-model={row.id} data-server={row.server}>
    <button type="button" aria-expanded={open} aria-controls={detailsId} onClick={onToggle}>
      <span className="md-cell-name">
        <span className="hidden-text">{t.colModel} </span>
        {row.id}
        <small className="mute sm">
          <span className="hidden-text">, {t.maker} </span>
          {maker}{row.server === 'lmstudio' && row.info ? ' · LM Studio' : ''}
          {releaseShort && <span className="md-nw"> · <span className="hidden-text">{t.colReleased} </span>{releaseShort}</span>}
        </small>
      </span>
      <span className="mute sm md-h">
        <span className="hidden-text">, {t.colUse} </span>
        {row.info ? useText(row.info.use) : t.noData}
      </span>
      <span className="md-h">
        <span className="hidden-text">, {t.colInput} </span>
        <i className={`md-tag${vision ? ' v' : ''}`}>
          {vision === null ? t.noData : vision ? t.textAndImage : t.textOnly}
        </i>
      </span>
      <span className="mute sm md-h md-rel">
        <span className="hidden-text">, {t.colReleased} </span>
        {releaseShort ?? t.noData}
      </span>
      <span className="mute sm md-h">
        <span className="hidden-text">, {t.colSize} </span>
        {formatBytes(bytes, t.noData)}
      </span>
      <Popularity downloads={downloads} likes={likes} keepColumn narrowLabels />
      <span className="md-cell-fit">
        <span className="md-k"><span className="hidden-text">, </span>{t.colFit}<span className="hidden-text"> </span></span>
        <FitBadge fit={row.fit} label={fitText(row.fit)} />
      </span>
    </button>

    {open && <div id={detailsId} className="md-dt">
      {row.server === 'lmstudio' && <p className="note sm" style={{margin: 0}}>{t.lmStudioDetailNote}</p>}
      <p className="md-summary">{row.info ? row.info.summary[lang] : t.customNotInCatalog}</p>

      <dl className="md-facts">
        <div><dt>{t.kind}</dt><dd>{vision === null ? t.noData : vision ? t.vlmDesc : t.llmDesc}</dd></div>
        <div><dt>{t.maker}</dt><dd>{row.info?.maker ?? t.noData}</dd></div>
        <div><dt>{t.released}</dt><dd>{row.info
          ? (row.info.released.basis === 'announced' ? t.releasedAnnounced(row.info.released.date) : t.releasedRegistered(row.info.released.date))
          : t.noData}</dd></div>
        <div><dt>{t.parameters}</dt><dd>{row.info ? row.info.parameters[lang] : t.noData}</dd></div>
        <div><dt>{t.korean}</dt><dd>{row.info?.korean ? row.info.korean[lang] : t.noData}</dd></div>
        <div><dt>{t.tools}</dt><dd>{tools === null ? t.noData : tools ? t.supported : t.notSupported}</dd></div>
        <div><dt>{t.context}</dt><dd>{context !== null ? formatContext(context) : t.noData}</dd></div>
        <div><dt>{t.license}</dt><dd>{row.info
          ? [row.info.license.name, row.info.license.note?.[lang]].filter(Boolean).join(' · ')
          : t.noData}</dd></div>
        <div><dt>{t.ollamaDownloads}</dt><dd>{downloads
          ? <>{formatCount(downloads.count, lang)} <span className="mute sm">{downloads.readAt}</span></> : t.noData}</dd></div>
        <div><dt>{t.hfLikes}</dt><dd>{likes
          ? <>{likes.count.toLocaleString(lang)} <span className="mute sm">{likes.readAt}</span></> : t.noData}</dd></div>
      </dl>

      <div className="md-sub" data-section="memory">
        <span className="md-sub-title">{t.memorySection}</span>
        {memory ? <>
          <div className="md-measure">
            <span className="mute sm">{t.memoryTotal}</span>
            <div>
              <b>{t.approxSize(formatBytes(memory.total, t.noData))}</b>
              <span className="mute sm md-mem-note">{t.memoryFormula}</span>
            </div>
          </div>
          {memory.shared ? <div className="md-measure">
            <span className="mute sm">{t.sharedMemory}</span>
            <div>
              <b>{t.sharedMemUsed(formatBytes(memory.total, t.unknown), formatBytes(memory.gpu!.free, t.unknown), formatBytes(memory.ramTotal, t.unknown))}</b>
              <span className="mute sm md-mem-note">{t.sharedMemNote}</span>
            </div>
          </div> : <>
            <div className="md-measure">
              <span className="mute sm">{t.gpuMemory}</span>
              {memory.gpu
                ? <b>{t.gpuMemUsed(formatBytes(memory.gpu.used, t.unknown), formatBytes(memory.gpu.free, t.unknown), formatBytes(memory.gpu.total, t.unknown))}</b>
                : <span className="mute">{t.noGpuInfo}</span>}
            </div>
            <div className="md-measure">
              <span className="mute sm">{t.ramMemory}</span>
              <b>{memory.ramUsed === 0
                ? t.ramUnused
                : memory.gpu === null
                ? t.ramAll(formatBytes(memory.ramUsed, t.unknown), formatBytes(memory.ramTotal, t.unknown))
                : t.ramExtra(formatBytes(memory.ramUsed, t.unknown), formatBytes(memory.ramTotal, t.unknown))}</b>
            </div>
          </>}
          {memory.hard && <p className="err sm" data-memory-hard="">{t.memoryNotEnough}</p>}
        </> : <p className="mute sm">{t.noData}</p>}
      </div>

      <div className="md-sub">
        <span className="md-sub-title">{t.scoresTitle}</span>
        {row.info && row.info.scores.length > 0 ? <>
          {row.info.scores.map((s, i) => {
            const title = s.label[lang].includes(s.test) ? s.label[lang] : `${s.label[lang]} (${s.test})`;
            return <div key={`${s.test}-${i}`} className="md-score">
              <span>{title}</span>
              <b>{s.value}</b>
              <span className="mute sm md-by">{t.measuredBy(s.by)}</span>
            </div>;
          })}
          <p className="mute sm">{t.scoresDisclaimer}</p>
        </> : <p className="mute sm">{t.noData}</p>}
      </div>

      <div className="md-sub">
        <span className="md-sub-title">{t.measuredTitle}</span>
        {row.info?.coding && <div className="md-measure">
          <span>{t.codingTasks}</span>
          <b>{t.passedOf(row.info.coding.passed, row.info.coding.runs)}</b>
        </div>}
        {row.measured && <>
          <div className="md-measure"><span>{t.speed}</span><b>{t.tokensPerSec(Math.round(row.measured.tokensPerSecond))}</b></div>
          <div className="md-measure"><span>{t.gpuRatio}</span><b>{row.measured.gpuPercent !== null ? `${Math.round(row.measured.gpuPercent)}%` : t.noData}</b></div>
          <div className="md-measure"><span>{t.testedContext}</span><b>{formatContext(row.measured.context)}</b></div>
          <div className="md-measure"><span>{t.toolCalls}</span><b>{t.passedOf(row.measured.tools.passed, row.measured.tools.of)}</b></div>
        </>}
        {!row.measured && !row.info?.coding && <p className="mute sm">{t.measuredEmpty}</p>}
        {warnCoding && row.info?.coding && <p className="md-warn sm">{t.codingWarn(row.info.coding.passed, row.info.coding.runs)}</p>}
        {row.testing && <p role="status" className="mute sm">{t.testing}</p>}
        {row.testError && <p role="alert" className="err sm">{row.testError}</p>}
      </div>

      {actions}
    </div>}
  </div>;
}

function ModelActions({row, ollama, busy, error, onDownload, onStop, onTest, onDelete}: {
  row: ModelRow; ollama: 'ready' | 'stopped' | 'missing' | 'unknown'; busy: boolean; error: unknown;
  onDownload(): void; onStop(): void; onTest(): void; onDelete(): void;
}) {
  const {lang} = useApp(), t = useWords(words);
  const errEl = error !== undefined ? <div role="alert" className="err sm">{errorText(error, lang)}</div> : null;

  if (row.server === 'lmstudio') return <div className="mute sm">{t.lmStudioReadOnly}</div>;

  // Unfinished download state ALWAYS takes precedence over installed, so a partial/failed download never looks downloaded.
  if (row.download) {
    const pct = downloadPercent(row.download);
    const doneText = formatBytes(row.download.done, t.unknown);
    const totalText = row.download.total !== null ? formatBytes(row.download.total, t.unknown) : null;
    const sizeProgress = totalText ? `${doneText} / ${totalText}` : doneText;
    const leftText = formatDurationLeft(row.download.secondsLeft, lang);

    if (row.download.state === 'running') {
      const status = [t.downloading + (pct !== null ? ` ${pct}%` : ''), sizeProgress, leftText].filter(Boolean).join(' · ');
      return <div className="md-prog-box">
        <div className="md-prog-head">
          <span className="mute sm">{status}</span>
          <Button kind="sec" disabled={busy || ollama !== 'ready'} onClick={onStop}>{t.stop}</Button>
        </div>
        <div className="md-bar" role="progressbar" aria-label={t.downloadProgressLabel(row.id)}
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
          <i style={{width: `${pct ?? 10}%`}} />
        </div>
        {errEl}
      </div>;
    }

    if (row.download.state === 'stopped') {
      const status = [t.stopped + (pct !== null ? ` ${pct}%` : ''), sizeProgress].filter(Boolean).join(' · ');
      return <div className="md-prog-box">
        <div className="md-prog-head">
          <span className="mute sm">{status}</span>
          <Button kind="pri" disabled={busy || ollama !== 'ready'} onClick={onDownload}>{t.resume}</Button>
        </div>
        <div className="md-bar stopped" role="progressbar" aria-label={t.downloadProgressLabel(row.id)}
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
          <i style={{width: `${pct ?? 0}%`}} />
        </div>
        {errEl}
      </div>;
    }

    return <div className="md-prog-box">
      <div role="alert" className="err sm">
        {t.downloadFailed}{row.download.reason ? `: ${row.download.reason}` : ''}
      </div>
      <div className="md-act">
        <Button kind="sec" disabled={busy || ollama !== 'ready'} onClick={onDownload}>
          {row.download.done > 0 ? t.resume : t.retryDownload}
        </Button>
      </div>
      {errEl}
    </div>;
  }

  if (ollama !== 'ready') {
    return <span className="mute sm">{ollama === 'stopped' ? t.startNeeded : t.installNeeded}</span>;
  }

  if (isDownloaded(row)) {
    return <div className="md-prog-box">
      <div className="md-act">
        <Button kind="sec" disabled={busy || row.testing} onClick={onTest}>{row.testing ? t.testing : t.runTest}</Button>
        <Button kind="sec" disabled={busy || row.testing} onClick={onDelete}>{t.delete}</Button>
        <span className="mute sm">{t.downloaded(formatBytes(row.installed!.bytes, t.unknown))}</span>
      </div>
      {row.testError && <div role="alert" className="err sm">{row.testError}</div>}
      {errEl}
    </div>;
  }

  const size = effectiveBytes(row);
  const label = (row.fit === 'hard' ? t.downloadAnyway : t.download) + (size !== null ? ` · ${formatBytes(size, t.unknown)}` : '');
  return <div className="md-prog-box">
    <div className="md-act">
      <Button kind={row.fit === 'hard' ? 'sec' : 'pri'} disabled={busy} onClick={onDownload}>{label}</Button>
    </div>
    {errEl}
  </div>;
}

function DeleteModal({state, onConfirm, onClose}: {
  state: DeleteState; onConfirm(confirmed: boolean): Promise<void>; onClose(): void;
}) {
  const {lang} = useApp(), t = useWords(words), shared = useWords(common);
  const [busy, setBusy] = useState(false), [error, setError] = useState<unknown>(undefined);
  const {row, inUse} = state;
  const size = formatBytes(effectiveBytes(row), t.unknown);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await onConfirm(inUse !== null);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  const teamsList = inUse?.teams.map(u => `${u.project} (${u.team})`).join(', ') ?? '';
  return <Modal title={inUse ? t.inUseTitle : t.deleteTitle} onClose={onClose}>
    <div className="stack">
      <p className="mute">
        {inUse
          ? (teamsList ? t.inUseBody(teamsList) : t.inUseFallback(inUse.reason))
          : t.deleteBody(row.id, size)}
      </p>
      {error !== undefined && <div role="alert" className="err sm">{errorText(error, lang)}</div>}
      <div className="bar">
        <span className="sp" />
        <Button onClick={onClose}>{shared.cancel}</Button>
        <Button kind="pri" disabled={busy} onClick={() => void submit()}>{inUse ? t.deleteAnyway : t.delete}</Button>
      </div>
    </div>
  </Modal>;
}

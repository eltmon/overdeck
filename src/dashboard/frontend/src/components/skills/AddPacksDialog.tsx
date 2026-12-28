/**
 * Add packs dialog (PAN-5540): the dashboard's trust step for known skill
 * packs, built on the same `addPack` core the CLI uses.
 *
 * On open it previews every pack in order, one request at a time (each
 * request fetches a git repo; a pack's first fetch clones it and can take
 * tens of seconds). Rows not yet started say "Waiting…"; the row being
 * fetched counts its seconds, so a slow first fetch never looks frozen
 * (PAN-5682). Each preview shows what `pan skills pack add`
 * prints before "Trust this commit?". **Trust and add** then adds the
 * previewed packs one at a time with their previewed commits. A pack already
 * added is skipped; a pack whose ref moved since the preview is previewed
 * again and waits for another trust; a failure marks only that pack.
 *
 * Skills from npm packages are confirmed per project (PAN-7837). Without `projectKey` the server answers
 * `project-needed`; that row then asks for the project and is previewed once one is chosen.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import { Modal } from '../shared/Modal';
import formStyles from '../shared/ModalForm.module.css';
import { PackApiKeyField } from './PackApiKeyField';
import { addPack, PACK_ADD_INVALIDATES, previewPack, type NpmPackage, type PackPreviewDto } from './availablePacks';

type RowState =
  | { kind: 'queued' }
  | { kind: 'previewing'; startedAt: number }
  | { kind: 'ready'; preview: PackPreviewDto }
  | { kind: 'adding'; preview: PackPreviewDto }
  | { kind: 'added'; preview: PackPreviewDto }
  | { kind: 'skipped' }
  | { kind: 'needs-project' }
  | { kind: 'failed'; message: string; retry: 'preview' | 'add'; preview?: PackPreviewDto };

interface Row {
  state: RowState;
  /** Shown above the row until the next trust: why this pack was previewed again. */
  note?: string;
  /** The project chosen in this row. */
  project?: string;
}

export interface AddPacksDialogProps {
  title: string;
  packIds: readonly string[];
  /** The project whose npm packages are confirmed; asked for in the row when missing. */
  projectKey?: string;
  onClose: () => void;
  onAdded?: (ids: string[]) => void;
}

const CHANGED_NOTE = 'The pack changed since the preview.';
/** After this many seconds the fetching row explains why it is slow. */
const SLOW_FETCH_SECONDS = 10;
/** A row whose fetch starts now; called from the preview loop, never during render. */
const fetchStarted = (): RowState => ({ kind: 'previewing', startedAt: Date.now() });
const short = (commit: string) => commit.slice(0, 7);
const plural = (n: number) => `${n} pack${n === 1 ? '' : 's'}`;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function AddPacksDialog({ title, packIds, projectKey, onClose, onAdded }: AddPacksDialogProps) {
  const queryClient = useQueryClient();
  const [rows, setRows] = useState<Record<string, Row>>(() =>
    Object.fromEntries(packIds.map(id => [id, { state: { kind: 'queued' } } satisfies Row])),
  );
  const [adding, setAdding] = useState(false);
  const [addedCount, setAddedCount] = useState<number | null>(null);
  const started = useRef(false);

  const setRow = (id: string, state: RowState, note?: string | null) =>
    setRows(prev => ({ ...prev, [id]: { ...prev[id], state, note: note === null ? undefined : (note ?? prev[id]?.note) } }));

  const runPreview = async (id: string, project: string | undefined) => {
    setRow(id, fetchStarted());
    try {
      const result = await previewPack(id, project);
      if (result.ok && result.body) setRow(id, { kind: 'ready', preview: result.body.preview });
      else if (result.code === 'exists') setRow(id, { kind: 'skipped' }, null);
      else if (result.code === 'project-needed') setRow(id, { kind: 'needs-project' }, null);
      else setRow(id, { kind: 'failed', message: result.error ?? `HTTP ${result.status}`, retry: 'preview' });
    } catch (error) {
      setRow(id, { kind: 'failed', message: messageOf(error), retry: 'preview' });
    }
  };

  /** One add; true when the pack was registered. */
  const runAdd = async (id: string, preview: PackPreviewDto): Promise<boolean> => {
    setRow(id, { kind: 'adding', preview }, null);
    try {
      const result = await addPack(id, preview.commit, preview.packages?.project);
      if (result.ok) {
        setRow(id, { kind: 'added', preview: result.body?.preview ?? preview });
        return true;
      }
      if (result.code === 'exists') {
        setRow(id, { kind: 'skipped' });
      } else if (result.code === 'commit-changed') {
        setRow(id, fetchStarted(), CHANGED_NOTE);
        await runPreview(id, preview.packages?.project);
      } else {
        setRow(id, { kind: 'failed', message: result.error ?? `HTTP ${result.status}`, retry: 'add', preview });
      }
    } catch (error) {
      setRow(id, { kind: 'failed', message: messageOf(error), retry: 'add', preview });
    }
    return false;
  };

  const finishAdds = async (added: string[]) => {
    await Promise.all(PACK_ADD_INVALIDATES.map(queryKey => queryClient.invalidateQueries({ queryKey: [...queryKey] })));
    setAddedCount(count => (count ?? 0) + added.length);
    if (added.length > 0) onAdded?.(added);
  };

  useEffect(() => {
    // StrictMode mounts effects twice in dev; previews start once.
    if (started.current) return;
    started.current = true;
    void (async () => {
      for (const id of packIds) await runPreview(id, projectKey);
    })();
  }, []);

  const ready = packIds.flatMap(id => {
    const state = rows[id]?.state;
    return state?.kind === 'ready' ? [{ id, preview: state.preview }] : [];
  });
  const busy =
    adding || packIds.some(id => ['queued', 'previewing', 'adding'].includes(rows[id]?.state.kind ?? ''));

  const trust = async () => {
    setAdding(true);
    const added: string[] = [];
    // runAdd never throws: every failure becomes that row's failed state.
    for (const { id, preview } of ready) {
      if (await runAdd(id, preview)) added.push(id);
    }
    setAdding(false);
    await finishAdds(added);
  };

  const chooseProject = (id: string, project: string) => {
    setRows(prev => ({ ...prev, [id]: { state: { kind: 'queued' }, project } }));
    void runPreview(id, project);
  };

  const retry = async (id: string, state: Extract<RowState, { kind: 'failed' }>) => {
    if (state.retry === 'add' && state.preview) {
      setAdding(true);
      const added = await runAdd(id, state.preview);
      setAdding(false);
      await finishAdds(added ? [id] : []);
      return;
    }
    await runPreview(id, rows[id]?.project ?? projectKey);
  };

  return (
    <Modal
      title={title}
      size="wide"
      onClose={onClose}
      dismissible={!adding}
      pinned={addedCount ? <p className="pt-2 text-sm text-foreground" role="status">Added {plural(addedCount)}.</p> : undefined}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-3 sm:flex-nowrap">
          <p className="mr-auto max-w-[44ch] basis-full text-xs sm:basis-auto leading-5 text-muted-foreground">
            {ready.some(({ preview }) => preview.packages)
              ? 'Adding trusts these commits and the installed text of these packages, and turns nothing on. Turn packs on in Skill packs.'
              : 'Adding trusts these commits and turns nothing on. Turn packs on in Skill packs.'}
          </p>
          <button type="button" className={formStyles.button} onClick={onClose} disabled={adding}>
            {addedCount !== null && ready.length === 0 ? 'Done' : 'Cancel'}
          </button>
          {(addedCount === null || ready.length > 0) && (
            <button
              type="button"
              className={formStyles.primaryButton}
              disabled={busy || ready.length === 0}
              onClick={() => void trust()}
            >
              Trust and add {plural(ready.length)}
            </button>
          )}
        </div>
      }
    >
      <div className="divide-y divide-border py-2">
        {packIds.map(id => {
          const row = rows[id];
          if (!row) return null;
          return (
            <PackPreviewRow
              key={id}
              id={id}
              row={row}
              disabled={busy}
              onRetry={state => void retry(id, state)}
              onChooseProject={projectKey ? undefined : project => chooseProject(id, project)}
            />
          );
        })}
      </div>
    </Modal>
  );
}

function statusText(state: RowState): string {
  switch (state.kind) {
    case 'queued':
      return 'Waiting…';
    case 'previewing':
      return 'Fetching…';
    case 'ready':
      return 'ready to add';
    case 'adding':
      return 'Adding…';
    case 'added':
      return 'added';
    case 'skipped':
      return 'already added';
    case 'needs-project':
      return 'choose a project';
    case 'failed':
      return state.retry === 'add' ? 'add failed' : 'preview failed';
  }
}

interface PackPreviewRowProps {
  id: string;
  row: Row;
  disabled: boolean;
  onRetry: (state: Extract<RowState, { kind: 'failed' }>) => void;
  /** Absent when the dialog was opened for one project. */
  onChooseProject?: (project: string) => void;
}

function PackPreviewRow({ id, row, disabled, onRetry, onChooseProject }: PackPreviewRowProps) {
  const { state } = row;
  const preview = 'preview' in state ? state.preview : undefined;
  return (
    <div data-add-pack={id} className="space-y-1 py-3 text-xs leading-5">
      <div className="flex items-baseline gap-2">
        <span className="font-mono-ui text-[13px] text-foreground">{id}</span>
        <span className="text-muted-foreground">{statusText(state)}</span>
        {state.kind === 'previewing' && <FetchElapsed startedAt={state.startedAt} />}
      </div>
      {onChooseProject && (state.kind === 'needs-project' || (row.project && state.kind !== 'added')) && (
        <ProjectChoice value={row.project ?? ''} disabled={disabled} onChoose={onChooseProject} />
      )}
      {row.note && <p className="text-body-foreground">{row.note}</p>}
      {state.kind === 'failed' && (
        <p className="text-body-foreground">
          {state.message}{' '}
          <button type="button" className="underline underline-offset-2" disabled={disabled} onClick={() => onRetry(state)}>
            Retry
          </button>
        </p>
      )}
      {preview && <PreviewDetails preview={preview} />}
      {state.kind === 'added' && state.preview.apiKey && <PackApiKeyField packId={id} apiKey={state.preview.apiKey} />}
    </div>
  );
}

/** The project whose installed npm packages a row previews (PAN-7837). */
function ProjectChoice({ value, disabled, onChoose }: { value: string; disabled: boolean; onChoose: (project: string) => void }) {
  const selectId = useId();
  const projects = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 });
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <label htmlFor={selectId} className="text-body-foreground">These skills come with a project's npm packages. Project:</label>
      <select
        id={selectId}
        className="min-w-0 max-w-full rounded-[var(--radius-sm)] border border-border bg-card px-2 py-1 text-xs text-foreground"
        value={value}
        disabled={disabled}
        onChange={event => onChoose(event.target.value)}
      >
        <option value="" disabled>
          {projects.isError ? 'Projects could not be loaded' : projects.data ? 'Choose a project' : 'Loading projects…'}
        </option>
        {(projects.data ?? []).map(project => (
          <option key={project.key} value={project.key}>{project.name ?? project.key}</option>
        ))}
      </select>
    </div>
  );
}

/** Seconds since the fetch started, ticking once a second; a hint once it is slow. */
function FetchElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return (
    <span className="text-muted-foreground" data-fetch-elapsed>
      {seconds}s{seconds >= SLOW_FETCH_SECONDS && ' · the first fetch of a pack clones its repo'}
    </span>
  );
}

const describePackage = (pkg: NpmPackage) => `${pkg.name} ${pkg.version ?? '(no version)'}, ${pkg.license ?? 'no licence stated'}`;

/** PAN-7837: the rows only a pack of npm packages has. */
function packageDetails({ packages, diff }: PackPreviewDto): Array<[string, string]> {
  if (!packages) return [];
  const changes = diff
    ? (['added', 'changed', 'removed'] as const).filter(kind => diff[kind].length > 0).map(kind => `${kind}: ${diff[kind].join(', ')}`)
    : [];
  const rows: Array<[string, string[]]> = [
    ['Project', [packages.project]],
    ['Changed', changes],
    ['Packages', packages.loaded.map(pkg => `${describePackage(pkg)}, ${pkg.skills.length} skill${pkg.skills.length === 1 ? '' : 's'}`)],
    ['Found, not loaded', packages.broughtAlong.map(describePackage)],
    ['No skills by the makers', packages.withoutSkills.map(pkg => pkg.name)],
    ['Not read', packages.refused.map(entry => `${entry.name}: ${entry.reason}`)],
  ];
  return rows.filter(([, lines]) => lines.length > 0).map(([label, lines]) => [label, lines.join(label === 'No skills by the makers' ? ', ' : '\n')]);
}

/** D-14: the rows `pan skills pack add` prints for a pack without a runtime or a build. */
function PreviewDetails({ preview }: { preview: PackPreviewDto }) {
  const optIn = preview.skills.filter(skill => skill.optIn).map(skill => skill.name);
  const executables = preview.executables.length > 3 ? [...preview.executables.slice(0, 3), '…'] : preview.executables;
  const details: Array<[string, string]> = [
    ['Source', `${preview.url} @ ${preview.ref} (${short(preview.commit)})`],
    ...(preview.pluginRoot ? [['Root', preview.pluginRoot] as [string, string]] : []),
    ['Adapter', preview.adapter],
    ...(preview.author ? [['Maker', preview.author] as [string, string]] : []),
    ['License', preview.license ?? 'unknown'],
    ['Works in', `${preview.harnesses.join(', ')}. Other harnesses load no packs.`],
    ...packageDetails(preview),
    ['Skills', `${preview.skills.length}${optIn.length ? ` · ${optIn.length} opt-in: ${optIn.join(', ')}` : ''}`],
    ...(preview.excluded.length
      ? [['Not mounted', preview.excluded.map(entry => `${entry.name} (${entry.reason})`).join(', ')] as [string, string]]
      : []),
    ...(executables.length ? [['Executables', executables.join(', ')] as [string, string]] : []),
    ...(preview.mcpServers.length
      ? [['MCP servers', preview.mcpServers.map(server => `${server.name} (${server.url})`).join(', ')] as [string, string]]
      : []),
    ['Not applied', preview.notApplied.length ? preview.notApplied.join(', ') : 'none'],
  ];
  return (
    <>
      <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 text-muted-foreground">
        {details.map(([label, value]) => (
          <div key={label} className="contents">
            <dt>{label}</dt>
            <dd className="min-w-0 whitespace-pre-line break-words font-mono text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      {preview.disclosure && <p className="max-w-[96ch] text-body-foreground">{preview.disclosure}</p>}
    </>
  );
}

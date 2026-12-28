/**
 * The default project of each place of one chat install: the channels of Slack (PAN-6603 WI-3, FR-4)
 * and the spaces of Google Chat (PAN-7720 WI-4). `SlackChannelDefaults.tsx` and
 * `GoogleChatSpaceDefaults.tsx` give the texts and the requests.
 *
 * The map is in the config of the machine that gets the install's events (D-4), so the editor opens
 * only there and elsewhere says where to go. Nothing is loaded before the button opens it.
 * The map names no install, so an entry whose place is not listed stays visible by its id and can
 * be cleared (D-5). Names are third-party text and render as React text only.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../../lib/queryClientOptions';
import { apiError, type ApiResult, isOk } from './anywhereApi';
import type { IntegrationInstallRow } from './integrationsApi';

const ROWS_SHOWN = 50;

const buttonClass = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted/40 transition-colors disabled:opacity-50';
const fieldClass = 'rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground disabled:opacity-50';

/** Place id to project key. */
type StoredProjects = Readonly<Record<string, string>>;

export interface PlaceRow {
  readonly id: string;
  readonly label: string;
  readonly note: string | null;
}

export interface PlaceDefaults {
  /** The listed places, in their order. */
  readonly places: readonly PlaceRow[];
  readonly truncated: boolean;
  /** The whole map of the machine, which can name places that are not listed. */
  readonly stored: StoredProjects;
  readonly projects: ReadonlyArray<{ readonly key: string; readonly name: string }>;
}

/** What tells one kind of place from another. */
export interface PlaceKind {
  readonly queryKey: string;
  readonly load: (workspaceId: string) => Promise<ApiResult<PlaceDefaults>>;
  /** Null clears the default. The answer holds the whole map after the write. */
  readonly save: (workspaceId: string, id: string, projectKey: string | null) => Promise<ApiResult<{ readonly stored: StoredProjects }>>;
  readonly testIds: { readonly root: string; readonly editor: string; readonly elsewhere: string };
  /** The attribute of a row that holds the place's id. */
  readonly rowAttribute: `data-${string}`;
  readonly text: {
    readonly button: string;
    readonly intro: string;
    readonly filter: string;
    readonly loading: string;
    /** Before the reason. */
    readonly failed: string;
    readonly empty: string;
    readonly truncated: string;
    readonly noMatch: string;
    /** After the id of a stored entry that matches no listed place. */
    readonly unlisted: string;
    readonly elsewhere: (where: string) => string;
  };
}

interface EditorProps {
  readonly kind: PlaceKind;
  readonly workspaceId: string;
}

async function loadDefaults({ kind, workspaceId }: EditorProps): Promise<PlaceDefaults> {
  const result = await kind.load(workspaceId);
  if (isOk(result)) return result.body;
  throw new Error(apiError(result));
}

function rowsOf({ places, stored }: PlaceDefaults, note: string): PlaceRow[] {
  const listed = new Set(places.map((place) => place.id));
  const unlisted = Object.keys(stored).filter((id) => !listed.has(id)).sort();
  return [...places, ...unlisted.map((id) => ({ id, label: id, note }))];
}

function ProjectOptions({ projects, stored }: { projects: PlaceDefaults['projects']; stored: string | undefined }) {
  return (
    <>
      <option value="">Ask in the thread</option>
      {stored !== undefined && !projects.some((project) => project.key === stored) ? <option value={stored}>{stored} (not registered here)</option> : null}
      {projects.map((project) => (
        <option key={project.key} value={project.key}>
          {project.name === project.key ? project.key : `${project.name} (${project.key})`}
        </option>
      ))}
    </>
  );
}

function PlaceList({ kind, workspaceId, data }: EditorProps & { data: PlaceDefaults }) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState('');
  /** The change on its way to the server; every select waits for its answer, which holds the whole map. */
  const [pending, setPending] = useState<{ readonly id: string; readonly value: string } | null>(null);
  /** The places that had a default when the editor opened come first; a change does not move its row. */
  const [first] = useState<ReadonlySet<string>>(() => new Set(Object.keys(data.stored)));

  const needle = filter.trim().toLowerCase().replace(/^#/, '');
  const matching = rowsOf(data, kind.text.unlisted).filter((row) => row.label.toLowerCase().includes(needle));
  const shown = [...matching.filter((row) => first.has(row.id)), ...matching.filter((row) => !first.has(row.id))].slice(0, ROWS_SHOWN);
  const inputId = `${kind.testIds.root}-filter-${workspaceId}`;

  const save = async (id: string, value: string) => {
    setPending({ id, value });
    try {
      const result = await kind.save(workspaceId, id, value === '' ? null : value);
      if (isOk(result)) {
        const { stored } = result.body;
        // A read that began before the change would bring the old map back.
        await queryClient.cancelQueries({ queryKey: [kind.queryKey] });
        // The map belongs to the machine, so every open install shows the same one.
        queryClient.setQueriesData<PlaceDefaults>({ queryKey: [kind.queryKey] }, (old) => (old ? { ...old, stored } : old));
      } else {
        toast.error(apiError(result));
      }
    } catch (err) {
      toast.error((err as Error).message);
    }
    setPending(null);
  };

  return (
    <>
      <label htmlFor={inputId} className="block text-xs text-muted-foreground mt-2 mb-1">
        {kind.text.filter}
      </label>
      <input id={inputId} type="text" value={filter} onChange={(event) => setFilter(event.target.value)} className={`w-full ${fieldClass}`} />
      {data.places.length === 0 ? (
        <p className="text-xs text-muted-foreground pt-2 break-words">{kind.text.empty}</p>
      ) : null}
      {data.truncated ? <p className="text-xs text-muted-foreground pt-2">{kind.text.truncated}</p> : null}
      {shown.length === 0 && needle !== '' ? <p className="text-xs text-muted-foreground pt-2">{kind.text.noMatch}</p> : null}
      <ul className="pt-1">
        {shown.map((row) => {
          const stored = data.stored[row.id];
          return (
            <li key={row.id} {...{ [kind.rowAttribute]: row.id }} className="flex flex-wrap items-center justify-between gap-2 py-1">
              <span className="min-w-0 flex-1 basis-32 break-words text-xs text-foreground">
                {row.label}
                {row.note === null ? null : <span className="text-muted-foreground"> {row.note}</span>}
              </span>
              <select
                aria-label={`Default project for ${row.label}`}
                value={pending?.id === row.id ? pending.value : (stored ?? '')}
                disabled={pending !== null}
                onChange={(event) => void save(row.id, event.target.value)}
                className={`w-48 max-w-full ${fieldClass}`}
              >
                <ProjectOptions projects={data.projects} stored={stored} />
              </select>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function PlaceEditor({ kind, workspaceId }: EditorProps) {
  const { data, error, isLoading } = useQuery({
    queryKey: [kind.queryKey, workspaceId],
    queryFn: () => loadDefaults({ kind, workspaceId }),
    // An empty list is read again when it opens again: its text asks the person to do just that.
    staleTime: (query) => (query.state.data?.places.length === 0 ? 0 : DEFAULT_QUERY_CLIENT_OPTIONS.queries.staleTime),
  });
  return (
    <div data-testid={kind.testIds.editor} className="mt-2 rounded-md border border-border p-2">
      <p className="text-xs text-muted-foreground break-words">{kind.text.intro}</p>
      {isLoading ? (
        <p className="text-xs text-muted-foreground pt-2">{kind.text.loading}</p>
      ) : error ? (
        <p className="text-xs text-destructive pt-2 break-words">{kind.text.failed} {(error as Error).message}</p>
      ) : data ? (
        <PlaceList kind={kind} workspaceId={workspaceId} data={data} />
      ) : null}
    </div>
  );
}

/** The button of an install's row and the editor it opens. */
export function ProjectDefaults({ install, kind }: { install: IntegrationInstallRow; kind: PlaceKind }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid={kind.testIds.root} className="mt-2">
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className={buttonClass}>
        {kind.text.button}
      </button>
      {open ? (
        install.target.thisMachine ? (
          <PlaceEditor kind={kind} workspaceId={install.workspaceId} />
        ) : (
          <p data-testid={kind.testIds.elsewhere} className="text-xs text-muted-foreground pt-2 break-words">
            {kind.text.elsewhere(install.target.label ?? 'the machine this installation sends events to')}
          </p>
        )
      ) : null}
    </div>
  );
}

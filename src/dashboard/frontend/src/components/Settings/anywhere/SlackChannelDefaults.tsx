/**
 * The default project of each channel of one Slack install (PAN-6603 WI-3, FR-4).
 *
 * The map is in the config of the machine that gets the install's events (D-4), so the editor opens
 * only there and elsewhere says where to go. Nothing is loaded before **Channel defaults** opens it.
 * The map names no workspace, so an entry whose channel is not listed stays visible by its id and can
 * be cleared (D-5). Slack names are third-party text and render as React text only.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { apiError, isOk } from './anywhereApi';
import { fetchSlackChannels, setSlackChannelProject, type IntegrationInstallRow, type SlackChannelsResponse } from './integrationsApi';

const ROWS_SHOWN = 50;
const CHANNELS_QUERY_KEY = 'anywhere-slack-channels';

const buttonClass = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted/40 transition-colors disabled:opacity-50';
const fieldClass = 'rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground disabled:opacity-50';

interface ChannelRow {
  readonly id: string;
  /** `#name`, or the id for a stored entry that matches no listed channel. */
  readonly label: string;
  readonly note: string | null;
}

async function loadChannels(workspaceId: string): Promise<SlackChannelsResponse> {
  const result = await fetchSlackChannels(workspaceId);
  if (isOk(result)) return result.body;
  throw new Error(apiError(result));
}

function rowsOf(data: SlackChannelsResponse): ChannelRow[] {
  const listed = new Set(data.channels.map((channel) => channel.id));
  const unlisted = Object.keys(data.channelProjects).filter((id) => !listed.has(id)).sort();
  return [
    ...data.channels.map((channel) => ({ id: channel.id, label: `#${channel.name}`, note: channel.isPrivate ? 'private' : null })),
    ...unlisted.map((id) => ({ id, label: id, note: '(a channel Overdeck is not in, or one of another workspace)' })),
  ];
}

function ProjectOptions({ projects, stored }: { projects: SlackChannelsResponse['projects']; stored: string | undefined }) {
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

function ChannelList({ workspaceId, data }: { workspaceId: string; data: SlackChannelsResponse }) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState('');
  /** The change on its way to the server; every select waits for its answer, which holds the whole map. */
  const [pending, setPending] = useState<{ readonly id: string; readonly value: string } | null>(null);
  /** The channels that had a default when the editor opened come first; a change does not move its row. */
  const [first] = useState<ReadonlySet<string>>(() => new Set(Object.keys(data.channelProjects)));

  const needle = filter.trim().toLowerCase().replace(/^#/, '');
  const matching = rowsOf(data).filter((row) => row.label.toLowerCase().includes(needle));
  const shown = [...matching.filter((row) => first.has(row.id)), ...matching.filter((row) => !first.has(row.id))].slice(0, ROWS_SHOWN);
  const inputId = `slack-channels-filter-${workspaceId}`;

  const save = async (id: string, value: string) => {
    setPending({ id, value });
    try {
      const result = await setSlackChannelProject(workspaceId, id, value === '' ? null : value);
      if (isOk(result)) {
        const { channelProjects } = result.body;
        // A read that began before the change would bring the old map back.
        await queryClient.cancelQueries({ queryKey: [CHANNELS_QUERY_KEY] });
        // The map belongs to the machine, so every open workspace shows the same one.
        queryClient.setQueriesData<SlackChannelsResponse>({ queryKey: [CHANNELS_QUERY_KEY] }, (old) => (old ? { ...old, channelProjects } : old));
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
        Filter channels
      </label>
      <input id={inputId} type="text" value={filter} onChange={(event) => setFilter(event.target.value)} className={`w-full ${fieldClass}`} />
      {data.channels.length === 0 ? (
        <p className="text-xs text-muted-foreground pt-2 break-words">
          Overdeck is in no channel yet. In Slack, write /invite @Overdeck in a channel, then open this again.
        </p>
      ) : null}
      {data.truncated ? <p className="text-xs text-muted-foreground pt-2">Showing only some of the channels.</p> : null}
      {shown.length === 0 && needle !== '' ? <p className="text-xs text-muted-foreground pt-2">No channel matches.</p> : null}
      <ul className="pt-1">
        {shown.map((row) => {
          const stored = data.channelProjects[row.id];
          return (
            <li key={row.id} data-channel-id={row.id} className="flex flex-wrap items-center justify-between gap-2 py-1">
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

function ChannelEditor({ workspaceId }: { workspaceId: string }) {
  const { data, error, isLoading } = useQuery({ queryKey: [CHANNELS_QUERY_KEY, workspaceId], queryFn: () => loadChannels(workspaceId) });
  return (
    <div data-testid="slack-channel-editor" className="mt-2 rounded-md border border-border p-2">
      <p className="text-xs text-muted-foreground break-words">
        A request that names no issue and no project goes to the channel&apos;s default project. Without one, Overdeck asks in the thread.
      </p>
      {isLoading ? (
        <p className="text-xs text-muted-foreground pt-2">Loading channels…</p>
      ) : error ? (
        <p className="text-xs text-destructive pt-2 break-words">Could not load channels: {(error as Error).message}</p>
      ) : data ? (
        <ChannelList workspaceId={workspaceId} data={data} />
      ) : null}
    </div>
  );
}

/** The **Channel defaults** button of a Slack row and the editor it opens. */
export function SlackChannelDefaults({ install }: { install: IntegrationInstallRow }) {
  const [open, setOpen] = useState(false);
  const where = install.target.label ?? 'the machine this installation sends events to';
  return (
    <div data-testid="slack-channel-defaults" className="mt-2">
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className={buttonClass}>
        Channel defaults
      </button>
      {open ? (
        install.target.thisMachine ? (
          <ChannelEditor workspaceId={install.workspaceId} />
        ) : (
          <p data-testid="slack-channels-elsewhere" className="text-xs text-muted-foreground pt-2 break-words">
            Channel defaults are kept on {where}. Open Settings there to change them.
          </p>
        )
      ) : null}
    </div>
  );
}

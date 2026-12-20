/**
 * The GitHub App card in Settings → GitHub (PAN-6896 WI-14): creates the user's own App, waits for
 * its installation, then shows what it lacks.
 *
 * Connect is two steps, like the account sign-in: the POST answers a link and the card shows it,
 * because a browser blocks a window opened after an `await`. The tab on GitHub cannot message this
 * one, so the card polls every 2 s while it waits.
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  GITHUB_APP_RELAY_NOTICE, gitHubAppMissingCount, gitHubAppRowId,
  type GitHubAppOwnerChoice, type GitHubAppRequirement, type GitHubAppView,
} from '@overdeck/contracts';

import { CheckGitHubAppButton, ExternalLink, GitHubAppMissingRows, GitHubAppOptionalRows } from './GitHubAppMissing';
import { GITHUB_APP_QUERY_KEY, loadGitHubApp, startGitHubConnect } from './githubAppApi';

const PRIMARY_BUTTON =
  'inline-block rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50';
const POLL_MS = 2_000;

/** Connected, and the first check has answered. That check runs last, after the App is in use. */
const isReady = (view: GitHubAppView | undefined): boolean => view?.state === 'connected' && view.check !== null;
const isWaiting = (view: GitHubAppView | undefined): boolean =>
  view?.connect?.state === 'pending' || view?.state === 'created' || (view?.state === 'connected' && !isReady(view));

function ownerText({ kind, login }: GitHubAppOwnerChoice): string {
  if (kind === 'organization') return `${login} (organization)`;
  return login === null ? 'Your account' : `${login} (your account)`;
}

function RequirementList({ title, rows }: { title: string; rows: readonly GitHubAppRequirement[] }) {
  return (
    <div>
      <h4 className="text-xs font-medium text-foreground mb-1">{title}</h4>
      <ul className="space-y-0.5 text-xs">
        {rows.map((row) => (
          <li key={gitHubAppRowId(row)}>
            <span className="text-foreground">{row.label}</span>
            <span className="text-muted-foreground">
              {row.access === null ? ': ' : row.access === 'write' ? ' (read and write): ' : ' (read-only): '}
              {row.reason}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function OptionalRequirementList({ rows, picked, onToggle }: {
  rows: readonly GitHubAppRequirement[];
  picked: ReadonlySet<string>;
  onToggle: (id: string) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <div>
      <h4 className="text-xs font-medium text-foreground mb-1">Optional, off unless you pick them</h4>
      <ul className="space-y-0.5 text-xs">
        {rows.map((row) => {
          const id = gitHubAppRowId(row);
          return (
            <li key={id}>
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={picked.has(id)}
                  onChange={() => onToggle(id)}
                />
                <span>
                  <span className="text-foreground">{row.label}</span>
                  <span className="text-muted-foreground">
                    {row.access === null ? ': ' : row.access === 'write' ? ' (read and write): ' : ' (read-only): '}
                    {row.reason}
                    {row.alsoAsks && ` Also asks for ${row.alsoAsks}.`}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ConnectForm({ view }: { view: GitHubAppView }) {
  const queryClient = useQueryClient();
  const [ownerIndex, setOwnerIndex] = useState(0);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const owner = view.owners[ownerIndex] ?? view.owners[0] ?? { kind: 'user', login: null };
  const connect = useMutation({
    mutationFn: (vars: { owner: GitHubAppOwnerChoice; optional: readonly string[] }) => startGitHubConnect(vars.owner, vars.optional),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: GITHUB_APP_QUERY_KEY }),
  });
  const required = view.requirements.filter(({ tier }) => tier === 'required');
  const optional = view.requirements.filter(({ tier }) => tier === 'optional');
  const toggle = (id: string) => setPicked((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Overdeck can create a GitHub App that only you own. Agents then push, review and merge as the App&apos;s bot, and
        Overdeck hears from GitHub at once. Without an App, Overdeck keeps using your gh account.
      </p>
      <RequirementList title="Permissions it asks for" rows={required.filter(({ kind }) => kind === 'permission')} />
      <RequirementList title="Events it listens to" rows={required.filter(({ kind }) => kind === 'event')} />
      <OptionalRequirementList rows={optional} picked={picked} onToggle={toggle} />
      <p className="text-xs text-muted-foreground">{GITHUB_APP_RELAY_NOTICE}</p>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Owner
          <select
            className="rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground"
            value={ownerIndex}
            onChange={(event) => setOwnerIndex(Number(event.target.value))}
          >
            {view.owners.map((choice, index) => (
              <option key={`${choice.kind}:${choice.login}`} value={index}>{ownerText(choice)}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className={PRIMARY_BUTTON}
          disabled={connect.isPending}
          onClick={() => connect.mutate({ owner, optional: [...picked] })}
        >
          Connect GitHub
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        The App works only on repositories of its owner. For an organization that is not listed, run{' '}
        <span className="font-mono">pan github connect --org &lt;name&gt;</span>.
      </p>
      {connect.error && <p className="text-xs text-destructive" role="alert">{connect.error.message}</p>}
    </>
  );
}

function ConnectArea({ view }: { view: GitHubAppView }) {
  const { connect } = view;
  if (connect.state === 'pending') {
    return (
      <div className="flex flex-wrap items-center gap-3">
        {connect.startUrl && <ExternalLink href={connect.startUrl} className={PRIMARY_BUTTON}>Open GitHub</ExternalLink>}
        <span className="text-xs text-muted-foreground">Waiting for GitHub…</span>
      </div>
    );
  }
  return (
    <>
      {connect.state === 'failed' && (
        <div className="space-y-1">
          <p className="text-xs text-destructive" role="alert">{connect.message}</p>
          {connect.deleteUrl && (
            <ExternalLink href={connect.deleteUrl} className="inline-block text-xs text-primary hover:underline">
              Delete the unfinished App on GitHub
            </ExternalLink>
          )}
        </div>
      )}
      {view.canConnect ? <ConnectForm view={view} /> : (
        <p className="text-xs text-muted-foreground">
          {view.blockedReason ?? <>Connect on this machine with <span className="font-mono">pan github connect</span>.</>}
        </p>
      )}
    </>
  );
}

function ConnectedArea({ view }: { view: GitHubAppView }) {
  const { check } = view;
  const missing = gitHubAppMissingCount(check);
  return (
    <>
      <div className="space-y-1 text-xs text-muted-foreground">
        <p>App: <span className="font-mono text-foreground">{view.slug ?? 'unknown'}</span></p>
        <p>{check ? `Last checked ${new Date(check.checkedAt).toLocaleString()}` : 'Not checked yet'}</p>
      </div>
      {check?.error && <p className="text-xs text-destructive">{check.error}</p>}
      {check && missing > 0 && <GitHubAppMissingRows check={check} />}
      {check && missing === 0 && check.error === null && (
        <p className="text-xs text-foreground">All required permissions and events are there.</p>
      )}
      {check && <GitHubAppOptionalRows check={check} />}
      <CheckGitHubAppButton />
    </>
  );
}

function CardBody({ view }: { view: GitHubAppView }) {
  switch (view.state) {
    case 'none':
      return <ConnectArea view={view} />;
    case 'incomplete':
      return <p className="text-xs text-destructive">{view.blockedReason}</p>;
    case 'created':
      return (
        <div className="flex flex-wrap items-center gap-3">
          {view.installUrl && <ExternalLink href={view.installUrl} className={PRIMARY_BUTTON}>Install on your repositories</ExternalLink>}
          <span className="text-xs text-muted-foreground">Waiting for the installation…</span>
        </div>
      );
    case 'connected':
      return <ConnectedArea view={view} />;
  }
}

export function GitHubConnectCard() {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: GITHUB_APP_QUERY_KEY,
    queryFn: ({ signal }) => loadGitHubApp(signal),
    refetchInterval: (query) => (isWaiting(query.state.data) ? POLL_MS : false),
  });

  // A new App changes who acts on each repository, so refresh the table below once.
  const ready = data === undefined ? null : isReady(data);
  const previousReady = useRef<boolean | null>(null);
  useEffect(() => {
    if (ready && previousReady.current === false) void queryClient.invalidateQueries({ queryKey: ['github-identities'] });
    previousReady.current = ready;
  }, [ready, queryClient]);

  return (
    <section
      aria-labelledby="github-app-title"
      data-component="github-connect-card"
      className="rounded-lg border border-border bg-card p-4 mb-6 space-y-3"
    >
      <h3 id="github-app-title" className="text-sm font-medium text-foreground">GitHub App</h3>
      {isLoading ? (
        <p className="text-xs text-muted-foreground">Loading the GitHub App…</p>
      ) : Array.isArray(data?.requirements) ? (
        <CardBody view={data} />
      ) : (
        <p className="text-xs text-muted-foreground">The GitHub App&apos;s status is unavailable.</p>
      )}
    </section>
  );
}

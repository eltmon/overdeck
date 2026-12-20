/**
 * What the user's GitHub App lacks, with one link per GitHub page that fixes it, and "Check
 * again" (PAN-6896). Settings → GitHub and the Needs-you card show the same parts.
 */
import type { MouseEvent, ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { GitHubAppCheck, GitHubAppMissing as MissingRow } from '@overdeck/contracts';

import { checkGitHubApp, GITHUB_APP_QUERY_KEY } from './githubAppApi';

/**
 * A link that opens outside Overdeck. The desktop app must hand it to the system browser: in a
 * child window the setup form would reach GitHub as a plain GET and lose the manifest.
 */
export function ExternalLink({ href, className, children }: { href: string; className: string; children: ReactNode }) {
  const open = (event: MouseEvent) => {
    const bridge = window.overdeckBridge;
    if (!bridge) return;
    event.preventDefault();
    void bridge.openExternal(href);
  };
  return <a href={href} target="_blank" rel="noreferrer" className={className} onClick={open}>{children}</a>;
}

function accessText({ access, current }: MissingRow): string {
  if (access === null) return 'event';
  const needed = access === 'write' ? 'read and write' : 'read-only';
  return current === null ? needed : `${needed}, now ${current}`;
}

function MissingGroup({ rows, href, linkText }: { rows: readonly MissingRow[]; href: string | null; linkText: string }) {
  return (
    <div className="space-y-1.5">
      <ul className="space-y-1 text-xs">
        {rows.map((row) => (
          <li key={`${row.kind}:${row.name}`}>
            <span className="font-medium text-foreground">{row.label}</span>{' '}
            <span className="text-muted-foreground">({accessText(row)}). {row.reason}</span>
          </li>
        ))}
      </ul>
      {href && <ExternalLink href={href} className="inline-block text-xs text-primary hover:underline">{linkText}</ExternalLink>}
    </div>
  );
}

/** The registration's rows first, then one group for each account that has to accept a change. */
export function GitHubAppMissingRows({ check }: { check: GitHubAppCheck }) {
  return (
    <div className="space-y-3" data-testid="github-app-missing">
      {check.missing.length > 0 && (
        <MissingGroup rows={check.missing} href={check.permissionsUrl} linkText="Open the App's permissions" />
      )}
      {check.installations.filter(({ missing }) => missing.length > 0).map((installation) => (
        <MissingGroup
          key={installation.id}
          rows={installation.missing}
          href={installation.reviewUrl}
          linkText={`Accept on ${installation.account}`}
        />
      ))}
    </div>
  );
}

export function CheckGitHubAppButton() {
  const queryClient = useQueryClient();
  const check = useMutation({
    mutationFn: checkGitHubApp,
    onSuccess: (view) => queryClient.setQueryData(GITHUB_APP_QUERY_KEY, view),
  });
  return (
    <div className="space-y-1">
      <button
        type="button"
        className="rounded-md border border-border px-3 py-1.5 text-xs text-foreground hover:bg-muted transition-colors disabled:opacity-50"
        disabled={check.isPending}
        onClick={() => check.mutate()}
      >
        {check.isPending ? 'Checking…' : 'Check again'}
      </button>
      {check.error && <p className="text-xs text-destructive" role="alert">{check.error.message}</p>}
    </div>
  );
}

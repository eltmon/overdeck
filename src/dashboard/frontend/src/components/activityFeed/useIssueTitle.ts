import { selectIssueByIdentifier, useDashboardStore } from '../../lib/store';

/** The feed row's title, else the issue list's: the server may fold a row before its issue cache has loaded. */
export function useIssueTitle(issueId: string | null | undefined, title?: string | null): string | null {
  const known = useDashboardStore((state) => (issueId ? selectIssueByIdentifier(issueId)(state)?.['title'] : undefined));
  return title || (typeof known === 'string' && known ? known : null);
}

/**
 * PAN-7144 · the palette's "Gather PRs from other projects": opens the ticket
 * page of the key in the query with its gather panel open. "gather ABC-123"
 * works for any key, also one the dashboard holds no issue for; a key alone
 * offers it, last in Issues, only for a known issue, so "gpt-5" is still text.
 */
import { Search } from 'lucide-react';

import { navigateToGatherPrs } from '../workspace/openMainWorkspace';

const LABEL = 'Gather PRs from other projects';
/** `ABC-123`, or a Rally id, which has no hyphen (`US123`). */
const TICKET_KEY = /\b(?:[A-Za-z][A-Za-z0-9_]*-\d+|(?:US|DE|TA|TC|F)\d+)\b/i;

export function gatherPrsAction(query: string, issues: readonly { identifier: string }[], setQuery: (query: string) => void) {
  const typed = TICKET_KEY.exec(query)?.[0].toUpperCase();
  const key = typed && (/gather/i.test(query) || issues.some((issue) => issue.identifier.toUpperCase() === typed)) ? typed : null;
  return {
    id: 'gather-prs',
    label: key ? `${LABEL} for ${key}` : `${LABEL}…`,
    description: key ? "Open the ticket's page and find its pull requests in every project" : 'Type a ticket key after it, for example: gather ABC-123',
    icon: Search,
    group: 'Issues',
    rank: Number.MAX_SAFE_INTEGER,
    // The query itself, so the row stays listed while the key is typed.
    keywords: key ? [query] : ['gather', 'pull requests', 'ticket'],
    ...(key ? { onSelect: () => navigateToGatherPrs(key) } : { keepOpen: true, onSelect: () => setQuery('gather ') }),
  };
}

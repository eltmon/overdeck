/**
 * The words for who works on an issue (PAN-7562): "Building: Fix login",
 * "Waiting: Fix login" or "Stalled: no agent since Dec 25". Every surface takes them from here, so the same issue
 * reads the same on Home, on Work, in the left list and on its own page.
 * `issueStanding` in `pipeline-helpers.ts` decides which of them an issue gets.
 *
 * `pipeline-helpers.ts` imports this module; never import it here.
 */
import type { IssueBuilder } from '../../lib/issueBuilders';

export interface IssueStanding {
  kind: 'building' | 'waiting' | 'stalled';
  /** The full words, for example "Building: Fix login". */
  text: string;
  /** The hover text. */
  title: string;
  /** The conversation in `text`. */
  link?: { text: string; href: string };
}

export function builderStanding(builder: IssueBuilder): IssueStanding {
  return {
    kind: builder.kind,
    text: `${builder.kind === 'building' ? 'Building' : 'Waiting'}: ${builder.name}`,
    title: builder.hint,
    link: { text: builder.name, href: builder.href },
  };
}

/** `sinceMs` is the newest known activity, 0 when none is known. The year follows when it is not this year. */
export function stalledStanding(sinceMs: number, now: number): IssueStanding {
  const since = new Date(sinceMs);
  const date = since.toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', ...(since.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
  });
  return {
    kind: 'stalled',
    text: sinceMs > 0 ? `Stalled: no agent since ${date}` : 'Stalled: no agent',
    title: 'It was started, but no agent or conversation works on it.',
  };
}

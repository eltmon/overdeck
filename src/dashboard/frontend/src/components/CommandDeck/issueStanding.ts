/**
 * The words for who works on an issue (PAN-7562): "Building: Fix login" or
 * "Waiting: Fix login". Every surface takes them from here, so the same issue
 * reads the same on Home, on Work, in the left list and on its own page.
 *
 * `pipeline-helpers.ts` imports this module; never import it here.
 */
import type { IssueBuilder } from '../../lib/issueBuilders';

export interface IssueStanding {
  kind: 'building' | 'waiting';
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

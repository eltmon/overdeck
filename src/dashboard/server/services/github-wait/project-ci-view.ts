/**
 * PAN-6698: the read model's per-project CI record for plain server code, which
 * cannot reach the Effect-held read model. `domain-services.ts` registers the
 * reader beside the event-store projection and reports each CI event after it
 * is applied, so a woken wait reads the new record.
 *
 * PAN-7660: the last finished record of each project is kept on disk. After a
 * start it is shown until GitHub was asked (`project-ci-refill-startup.ts`).
 * It is of a commit that may no longer be the newest one, so whoever decides
 * something reads `readProjectCi`, which does not know it.
 */
import type { ProjectCiSnapshot } from '@overdeck/contracts';

import { isFinishedSuite } from '../../../../lib/ci/project-ci-github.js';
import type { KeptAnswers } from '../../../../lib/kept-answers.js';
import { emitRepoChange } from './changes.js';

let reader: (projectKey: string) => ProjectCiSnapshot | null = () => null;
let kept: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;
/** The record names its own commit, so nothing has to say whether it is still that of the branch. */
const KEPT = 'last';
const keptKey = (projectKey: string): string => `last:${projectKey}`;

export function setProjectCiReader(next: (projectKey: string) => ProjectCiSnapshot | null): void {
  reader = next;
}

export function keepLastProjectCi(store: typeof kept): void {
  kept = store;
}

/** What GitHub said since the start; null before that. */
export function readProjectCi(projectKey: string): ProjectCiSnapshot | null {
  const record = reader(projectKey);
  return record?.lastKnown ? null : record;
}

/** The same, or what was known before the start. Only to be shown. */
export function readShownProjectCi(projectKey: string): ProjectCiSnapshot | null {
  return reader(projectKey);
}

/** The last finished record from before this start. */
export function lastProjectCi(projectKey: string): ProjectCiSnapshot | null {
  return (kept?.get(keptKey(projectKey), KEPT)?.value as ProjectCiSnapshot | undefined) ?? null;
}

export function noteProjectCiEvent(event: { type: string; payload?: unknown }): void {
  if (event.type !== 'project.ci_suite_observed' && event.type !== 'project.ci_head_observed') return;
  const { repo, projectKey } = (event.payload ?? {}) as { repo?: unknown; projectKey?: unknown };
  const record = typeof projectKey === 'string' ? readProjectCi(projectKey) : null;
  const suites = Object.values(record?.suites ?? {});
  if (record && suites.length > 0 && suites.every(isFinishedSuite)) kept?.set(keptKey(record.projectKey), KEPT, record);
  if (typeof repo === 'string') emitRepoChange(repo);
}

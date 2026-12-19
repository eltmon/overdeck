/**
 * PAN-6698: the read model's per-project CI record for plain server code, which
 * cannot reach the Effect-held read model. `domain-services.ts` registers the
 * reader beside the event-store projection and reports each CI event after it
 * is applied, so a woken wait reads the new record.
 */
import type { ProjectCiSnapshot } from '@overdeck/contracts';

import { emitRepoChange } from './changes.js';

let reader: (projectKey: string) => ProjectCiSnapshot | null = () => null;

export function setProjectCiReader(next: (projectKey: string) => ProjectCiSnapshot | null): void {
  reader = next;
}

export function readProjectCi(projectKey: string): ProjectCiSnapshot | null {
  return reader(projectKey);
}

export function noteProjectCiEvent(event: { type: string; payload?: unknown }): void {
  if (event.type !== 'project.ci_suite_observed' && event.type !== 'project.ci_head_observed') return;
  const repo = (event.payload as { repo?: unknown } | undefined)?.repo;
  if (typeof repo === 'string') emitRepoChange(repo);
}

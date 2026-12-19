/**
 * PAN-6698 WI-6: the in-process "GitHub state may have changed" bus that wakes
 * a wait. A leaf module, so the webhook coalescer, the commit ring and the
 * event-store projection can emit without importing the sources that read.
 *
 * One key per repository: `github:<owner>/<repo>`, lower case. An emit carries
 * no state; a listener re-reads.
 */
import { EventEmitter } from 'node:events';

export const githubStateChanges = new EventEmitter();
// One listener per pending wait, and many agents may wait on one repository.
githubStateChanges.setMaxListeners(0);

export function repoChangeKey(repository: string): string {
  return `github:${repository.toLowerCase()}`;
}

export function emitRepoChange(repository: string): void {
  githubStateChanges.emit(repoChangeKey(repository));
}

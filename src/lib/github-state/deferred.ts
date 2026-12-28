/**
 * PAN-7683: the repositories that the reader has not asked about since the start
 * because their turn has not come. With hundreds of quiet ones that takes more
 * than an hour. What is not known of them is no reason to ask GitHub: whoever
 * finds no answer looks here first, and waits for the turn.
 *
 * The reader's owner (`github-state-service.ts`) renews the list, and the Deacon
 * gets it with the local GitHub state (`remote-local-state.ts`). A list that is
 * too old counts for nothing, so a reader that stands still never hides a
 * repository for good.
 *
 * A leaf: it imports nothing.
 */
let deferred: ReadonlySet<string> = new Set();
let validUntilMs = 0;

/** Takes the newest list, `owner/name` in any case. After `validMs` without another one, nothing is deferred. */
export function setDeferred(repositories: readonly string[], validMs: number): void {
  deferred = new Set(repositories.map((name) => name.toLowerCase()));
  validUntilMs = Date.now() + validMs;
}

export function currentDeferred(): string[] {
  return Date.now() < validUntilMs ? [...deferred] : [];
}

export function isRepositoryDeferred(repository: string): boolean {
  return Date.now() < validUntilMs && deferred.has(repository.toLowerCase());
}

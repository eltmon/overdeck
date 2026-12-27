/**
 * PAN-6698 WI-14: the pull requests whose checks the reader keeps current: the
 * ones somebody waits on, watches, or works on. The pulse says enough about the others.
 */
import { prStateKey } from './store.js';
import { RALLY_ID } from '../issue-id-pattern.js';

const PR_KEY = /^pr:github\.com\/([^#]+)#(\d+)$/;
/** The head of a pull request the pipeline owns. */
const ISSUE_BRANCH = new RegExp(`^(?:feature|strike|bypass)/(?:${RALLY_ID}|[a-z][a-z0-9]*-\\d+)$`, 'i');

export class InterestSet {
  readonly #holds = new Map<string, number>();
  /** Called when a key is held for the first time, so the reader plans again. */
  onHold: (repository: string) => void = () => undefined;

  /** Keep a PR current until the returned function is called. Holds are counted. */
  hold(repository: string, number: number): () => void {
    const key = prStateKey(repository, number);
    const held = this.#holds.get(key) ?? 0;
    this.#holds.set(key, held + 1);
    if (held === 0) this.onHold(repository.toLowerCase());
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#holds.get(key) ?? 1) - 1;
      if (left > 0) this.#holds.set(key, left);
      else this.#holds.delete(key);
    };
  }

  heldRepositories(): string[] {
    return [...new Set([...this.#holds.keys()].flatMap((key) => PR_KEY.exec(key)?.[1] ?? []))];
  }

  heldNumbers(repository: string): number[] {
    return [...this.#holds.keys()].flatMap((key) => {
      const match = PR_KEY.exec(key);
      return match && match[1] === repository.toLowerCase() ? [Number(match[2])] : [];
    });
  }
}

export function isPipelineBranch(branch: string | null): boolean {
  return branch !== null && ISSUE_BRANCH.test(branch);
}

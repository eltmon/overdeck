/**
 * PAN-7440: when Linear, Rally and Jira are polled next survives a restart, in
 * `cache.db` beside their issues. `keptPollDelay` (`poll-cadence.ts`) is the rule.
 *
 * Each time is kept for one configuration, by its hash: after a restart with a
 * new key or project the tracker is read at once, and Linear in full. Nothing is
 * kept before `restore`, so a dashboard that does not poll writes nothing.
 */
import { createHash } from 'node:crypto';
import { loadConfigSync } from '../../../lib/config-yaml.js';
import { findJiraProjectsAsync } from '../../../lib/tracker/tracker-projects.js';
import type { CacheService } from './cache-service.js';
import { keptPollDelay, type KeptPoll } from './poll-cadence.js';
import { getLinearApiKey, getRallyConfig } from './tracker-config.js';

export type KeptTracker = 'linear' | 'rally' | 'jira';

const NEXT_POLL_KEY = 'next-poll';
const LINEAR_FULL_READ_KEY = 'full-refresh-at';

/** Null when the tracker is not configured. */
async function configurationOf(tracker: KeptTracker): Promise<unknown> {
  if (tracker === 'linear') return getLinearApiKey();
  if (tracker === 'rally') return getRallyConfig();
  const projects = await findJiraProjectsAsync();
  if (projects.length === 0) return null;
  const { jira, jiraEmail, jiraBaseUrl } = loadConfigSync().config.trackerKeys;
  return [projects, jira, jiraEmail, jiraBaseUrl, process.env.JIRA_API_TOKEN, process.env.JIRA_EMAIL, process.env.JIRA_BASE_URL];
}

export class KeptPolls {
  readonly #marks = new Map<string, string>();
  readonly #cache: Pick<CacheService, 'getStale' | 'set'>;

  constructor(cache: Pick<CacheService, 'getStale' | 'set'>) {
    this.#cache = cache;
  }

  /** What is left of the tracker's wait, null when it is polled now; and Linear's last full read, 0 when not known. */
  async restore(tracker: KeptTracker): Promise<{ wait: ReturnType<typeof keptPollDelay>; fullReadAt: number }> {
    try {
      const configuration = await configurationOf(tracker);
      if (!configuration) return { wait: null, fullReadAt: 0 };
      const mark = createHash('sha256').update(JSON.stringify(configuration)).digest('hex');
      this.#marks.set(tracker, mark);
      const now = Date.now();
      const kept = this.#cache.getStale(tracker, NEXT_POLL_KEY);
      const fullReadAt: unknown = tracker === 'linear' && kept?.data?.mark === mark ? this.#cache.getStale(tracker, LINEAR_FULL_READ_KEY)?.data : 0;
      return {
        wait: keptPollDelay({ kept, mark, hasRows: Boolean(this.#cache.getStale(tracker, 'issues')), now }),
        // A time in the future is from before the clock was set back.
        fullReadAt: typeof fullReadAt === 'number' && fullReadAt <= now ? fullReadAt : 0,
      };
    } catch (error) {
      console.warn(`[IssueDataService] ${tracker}: the time of its next poll is not known, so it is polled now:`, error);
      return { wait: null, fullReadAt: 0 };
    }
  }

  keepNextPoll(tracker: string, next: Omit<KeptPoll, 'mark'>): void {
    this.#keep(tracker, NEXT_POLL_KEY, { ...next, mark: this.#marks.get(tracker) });
  }

  keepLinearFullRead(at: number): void {
    this.#keep('linear', LINEAR_FULL_READ_KEY, at);
  }

  #keep(tracker: string, key: string, value: unknown): void {
    if (!this.#marks.has(tracker)) return;
    try {
      this.#cache.set(tracker, key, value);
    } catch (error) {
      console.warn(`[IssueDataService] ${tracker}: the time of its next poll was not kept:`, error);
    }
  }
}

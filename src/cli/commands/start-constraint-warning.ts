/**
 * PAN-6395 WI-12: the one warning line `pan start` prints for an issue that
 * pickup holds back (a hard dependency that has not landed, or a conflict zone
 * another in-flight issue holds). `pan start` never refuses for these: the
 * operator's manual start overrides them (FR-19, D-20, D-21).
 */
import { getDashboardApiUrl } from '../../lib/config.js';

const DEFAULT_TIMEOUT_MS = 2_000;

export interface StartConstraintWarningDeps {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** True when the issue already has a plan; picks the D-21 wording. Default true. */
  planned?: boolean;
  /** True for `--dry-run`, which starts nothing (PAN-8202). */
  dryRun?: boolean;
}

/** The warning line, or null when nothing holds the issue back or the dashboard cannot say. Never throws. */
export async function startConstraintWarning(issueId: string, deps: StartConstraintWarningDeps = {}): Promise<string | null> {
  const controller = new AbortController();
  // An AbortController with setTimeout, never AbortSignal.timeout, so tests can drive it with fake timers.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  });
  const read = (async (): Promise<string | null> => {
    const url = `${getDashboardApiUrl()}/api/backlog/issue-state?issueId=${encodeURIComponent(issueId)}`;
    const response = await (deps.fetchImpl ?? fetch)(url, { signal: controller.signal });
    if (!response.ok) return null;
    const body = await response.json() as { constraintSentence?: unknown };
    const sentence = typeof body.constraintSentence === 'string' ? body.constraintSentence : null;
    if (!sentence) return null;
    if (deps.dryRun) return `Warning: ${sentence} pan start only warns about this.`;
    return deps.planned === false
      ? `Warning: ${sentence} pan start plans it now; work starts on its own only once the wait clears, or run pan start again after planning to start it anyway.`
      : `Warning: ${sentence} Starting anyway because you ran pan start.`;
  })().catch(() => null);
  try {
    return await Promise.race([read, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

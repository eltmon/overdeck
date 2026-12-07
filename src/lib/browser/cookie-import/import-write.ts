/**
 * Writes a planned cookie import into a Playwright browser context (PAN-6045 PRD §5.8, D-9).
 *
 *   1. Domain-scoped replace (ORCA-9): for each imported domain, clear the profile's existing
 *      cookies of that exact domain and its dotted form only; every other sign-in survives.
 *   2. Write in batches of 100. One invalid cookie makes `addCookies` reject its whole batch, so a
 *      rejected batch is written again one cookie at a time and the rejects are counted.
 *   3. Read the context's cookies back once. Chromium can drop a cookie without an error, so
 *      `imported` counts the planned identities that are present, not the calls that succeeded.
 *
 * Callers hold the profile's cookie mutation lock (`withCookieMutationLock`). Nothing here logs a
 * cookie value.
 */
import type { BrowserContext } from 'playwright-core';

import { cookieIdentity, type ImportPlan, type PlannedCookie } from './import-plan.js';
import { cookiesWritten } from '../desktop/cookie-mirror.js';

export const IMPORT_BATCH_SIZE = 100;

export type ImportWriteContext = Pick<BrowserContext, 'addCookies' | 'clearCookies' | 'cookies'>;

export interface ImportWriteResult {
  /** Distinct planned cookies found in the context afterwards. */
  readonly imported: number;
  /** Cookies `addCookies` refused one at a time. */
  readonly rejected: number;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches `example.com` and `.example.com`, nothing else. */
export const domainReplacePattern = (domain: string) => new RegExp(`^\\.?${escapeRegExp(domain)}$`);

export async function writeImport(input: {
  readonly context: ImportWriteContext;
  readonly plan: ImportPlan;
  readonly onProgress: (written: number, currentDomain: string | null) => void;
  /** PAN-6050 D-6 rule 4: the profile whose native desktop partition hears the import at once. */
  readonly profileId?: string;
}): Promise<ImportWriteResult> {
  const { context, plan, onProgress } = input;
  for (const domain of plan.domains) await context.clearCookies({ domain: domainReplacePattern(domain) });

  const refused = new Set<PlannedCookie>();
  let written = 0;
  for (let start = 0; start < plan.writes.length; start += IMPORT_BATCH_SIZE) {
    const batch = plan.writes.slice(start, start + IMPORT_BATCH_SIZE);
    try {
      await context.addCookies(batch.map((write) => write.cookie));
    } catch {
      for (const write of batch) {
        try {
          await context.addCookies([write.cookie]);
        } catch {
          refused.add(write);
        }
      }
    }
    written += batch.length;
    onProgress(written, batch.at(-1)?.domain ?? null);
  }

  const present = new Set(
    (await context.cookies()).map((cookie) =>
      cookieIdentity({ name: cookie.name, domain: cookie.domain, path: cookie.path, partitionKey: cookie.partitionKey }),
    ),
  );
  const imported = new Set(plan.writes.filter((write) => !refused.has(write) && present.has(write.identity)).map((write) => write.identity));
  if (input.profileId !== undefined) await cookiesWritten(input.profileId);
  return { imported: imported.size, rejected: refused.size };
}

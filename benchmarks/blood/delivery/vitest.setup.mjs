/**
 * PAN-8104: admission and a private temp root for advisory.test.ts. It names
 * the file to the admission queue, so that a run with only `-t` does not count
 * as the whole suite.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setup, teardown } from '../../../tests/vitest-cpu-admission.ts';

export default async function advisorySetup() {
  await setup({ filters: ['benchmarks/blood/delivery/advisory.test.ts'] });
  const root = mkdtempSync(join(tmpdir(), 'pt-'));
  process.env.OVERDECK_TEST_HOME_ROOT = root;
  return async () => {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    await teardown();
  };
}

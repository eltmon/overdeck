/** PAN-8413: puts one of npm's answers into the memory of `npm-versions.ts`, without the network. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { askNpm, resetNpmVersionsForTests } from '../npm-versions.js';

/** Answer as if npm listed exactly `listed` when asked about `version`. */
export async function knowNpmAnswer(version: string, listed: readonly string[]): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'pan-8413-answer-'));
  const body = JSON.stringify({ versions: Object.fromEntries(listed.map((entry) => [entry, {}])) });
  await askNpm(version, 'foreground', {
    fetchImpl: async () => new Response(body),
    cachePath: join(dir, 'npm-versions.json'),
  });
  await rm(dir, { recursive: true, force: true });
}

export const forgetNpmAnswers = resetNpmVersionsForTests;

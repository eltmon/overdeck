/** A trial in a folder of its own: its mark, and the environment that its processes get. */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { trialEnvironment } from '../environment.js';
import { trialLayout } from '../identity.js';

export const TRIAL_CLIPROXY_PORT = 28317;

/** `root` is the folder to remove at the end. The person's own things go beside the trial, into `root`. */
export function makeTrial(): { root: string; folder: string; env: Record<string, string> } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'trial-')));
  const folder = join(root, 'trial');
  const { overdeckHome, home, mark } = trialLayout(folder);
  for (const dir of [overdeckHome, home]) mkdirSync(dir, { recursive: true });
  writeFileSync(mark, '{}');
  const env = trialEnvironment({
    folder, port: 23010, cliproxyPort: TRIAL_CLIPROXY_PORT, parentUrl: 'http://127.0.0.1:3010', parent: {},
  });
  return { root, folder, env };
}

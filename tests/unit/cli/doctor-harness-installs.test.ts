/** PAN-6891 WI-14: `pan doctor` names a first install that is older than another one. Every seam is injected. */
import { describe, expect, it } from 'vitest';

import { checkHarnessInstalls } from '../../../src/cli/commands/doctor-harness-installs.js';

const FIRST = '/home/u/.local/bin/codex';
const SECOND = '/opt/npm/bin/codex';

const check = (versions: Record<string, string | null>) => checkHarnessInstalls({
  listInstalls: async (harness) => (harness === 'codex' ? Object.keys(versions) : []),
  readVersion: async (path) => versions[path] ?? null,
  planFor: async (path) => ({ argv: [path, 'update'], display: 'codex update', reason: null, npmPackage: null }),
});

describe('checkHarnessInstalls (PAN-6891)', () => {
  it('warns with both installs and the command that updates the first one', async () => {
    await expect(check({ [FIRST]: '0.157.1', '/usr/bin/codex': '0.160.0', [SECOND]: '0.179.0' })).resolves.toEqual([{
      name: 'Codex CLI installs',
      status: 'warn',
      message:
        `${FIRST} is 0.157.1 and comes first on PATH; ${SECOND} is 0.179.0. ` +
        'Overdeck launches the first one unless a model needs a newer version.',
      fix: `Update: ${FIRST} update`,
    }]);
  });

  it.each([
    ['one install', { [FIRST]: '0.157.1' }],
    ['equal versions', { [FIRST]: '0.179.0', [SECOND]: '0.179.0' }],
    ['an older second install', { [FIRST]: '0.179.0', [SECOND]: '0.157.1' }],
    ['an unreadable first version', { [FIRST]: null, [SECOND]: '0.179.0' }],
    ['an unreadable second version', { [FIRST]: '0.157.1', [SECOND]: null }],
  ])('returns no row for %s', async (_label, versions) => {
    await expect(check(versions)).resolves.toEqual([]);
  });

  it('looks only at harnesses that declare a launch preflight', async () => {
    const asked: string[] = [];
    await checkHarnessInstalls({ listInstalls: async (harness) => { asked.push(harness); return []; } });
    expect(asked.sort()).toEqual(['claude-code', 'codex']);
  });
});

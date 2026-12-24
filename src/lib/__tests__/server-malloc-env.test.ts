/** PAN-7253: the server gets the malloc setting at its start, and nothing it starts inherits it. */
import { execFileSync } from 'node:child_process';

import { expect, it } from 'vitest';

import { dropServerMallocEnv, SERVER_MALLOC_ENV } from '../server-malloc-env.js';

it('is dropped from the environment and nothing else is', () => {
  const env: NodeJS.ProcessEnv = { PATH: '/bin', ...SERVER_MALLOC_ENV };
  dropServerMallocEnv(env);
  expect(env).toEqual({ PATH: '/bin' });
});

it('is gone from what the server starts, because the first import of the server drops it', () => {
  const script = `import ${JSON.stringify(new URL('../../dashboard/server/path-env.ts', import.meta.url).href)};
    import { execFileSync } from 'node:child_process';
    process.stdout.write(execFileSync('sh', ['-c', 'echo "\${MALLOC_MMAP_THRESHOLD_-unset}"'], { encoding: 'utf8' }));`;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, ...SERVER_MALLOC_ENV }, encoding: 'utf8', cwd: new URL('../../..', import.meta.url),
  });
  expect(out.trim()).toBe('unset');
});

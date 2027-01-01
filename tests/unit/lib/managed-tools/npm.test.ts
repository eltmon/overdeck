/** PAN-7650: what npm says went wrong is one readable sentence. `coding-agent-install.test.ts` covers the call itself. */
import { expect, it } from 'vitest';

import { runNpm } from '../../../../src/lib/managed-tools/npm.js';

it('leaves the stack trace of npm out of the reason', async () => {
  const failed = runNpm(['install', 'x'], () => undefined, {
    ensureNode: async () => ({ status: 'linked', path: '/opt/node/bin/node', message: '' }),
    run: async (_file, _args, { onLine }) => {
      [
        'npm error code ECONNREFUSED',
        'npm error FetchError: request to http://127.0.0.1:9/x failed, reason: connect ECONNREFUSED 127.0.0.1:9',
        'npm error     at ClientRequest.<anonymous> (/opt/node/lib/index.js:130:14)',
        'npm error     at ClientRequest.emit (node:events:519:28)',
      ].forEach(onLine);
      return 1;
    },
  });
  await expect(failed).rejects.toMatchObject({
    code: 'ECONNREFUSED',
    message: 'FetchError: request to http://127.0.0.1:9/x failed, reason: connect ECONNREFUSED 127.0.0.1:9',
  });
});

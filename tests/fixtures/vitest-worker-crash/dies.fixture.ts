import { it } from 'vitest';

// This worker belongs to the nested fixture run started by
// tests/integration/reporters/unfinished-files.test.ts, never to the suite
// that is running this file, so signalling its own pid is safe (PAN-6932).
it('kills its own worker mid-test', async () => {
  process.kill(process.pid, 'SIGTERM');
  await new Promise(() => {});
});

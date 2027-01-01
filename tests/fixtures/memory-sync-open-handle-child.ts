/** Child of tests/unit/cli/memory-sync.test.ts (PAN-8440): `pan memory sync` with a handle that stays open. */
import { memorySyncCommand } from '../../src/cli/commands/memory-sync.js';

// Ref'd on purpose: it stands for the download that outlives its time limit. A command that only returns ends with 97.
setTimeout(() => process.exit(97), 20_000);

await memorySyncCommand({}, {
  sync: async () => ({
    status: 'synced',
    dir: '/op/.overdeck/context/memory',
    committed: false,
    pulled: [],
    pushed: false,
    conflicts: [],
    heldBack: [],
  }),
  setup: async () => {
    throw new Error('not used');
  },
  status: async () => {
    throw new Error('not used');
  },
  refreshVectors: async () => ({ ok: false, reason: 'timed out after 30000ms', timedOut: true }),
});

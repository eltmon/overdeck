import { it } from 'vitest';

// die-before-queue.cjs kills the worker assigned this file before Vitest
// queues the module, so this body never runs (PAN-6932).
it('never runs', () => {});

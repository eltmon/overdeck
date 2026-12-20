import { afterAll, afterEach } from 'vitest';
import { installWorkerSignalGuard } from './worker-signal-guard.js';

const guard = installWorkerSignalGuard(process as unknown as Parameters<typeof installWorkerSignalGuard>[0], afterEach);
// Vitest runs afterAll hooks in reverse registration order, so this setup
// file's afterAll (registered before any test file's own hooks) runs last —
// after a test file's own afterAll, which is where PAN-4925's afterEach
// check cannot see a swallowed refusal (PAN-6932 review).
afterAll(() => guard.assertNoPendingRefusals());

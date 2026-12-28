/**
 * PAN-7760: for a clean-up that makes the code under test write, such as a `stop()` that notes something: wait before the
 * folder is removed. What the test itself started has ended already, because `tests/setup/runner.ts` waits for it.
 */
export { writesHaveEnded } from '../setup/runner.js';

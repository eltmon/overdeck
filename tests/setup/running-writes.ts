/** Where the setup keeps the writes under way, and the runner finds them: both live in the same process, in different modules. */
export const RUNNING_WRITES = Symbol.for('overdeck.test.runningWrites');

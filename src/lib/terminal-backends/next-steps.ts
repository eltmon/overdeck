/**
 * What the reader does when Herdr cannot serve (PAN-8103). These sentences reach the pages, for
 * example under a first conversation that did not start, so they name no command. The CLI adds its
 * own hint (`src/cli/herdr-hint.ts`). No imports: the CLI entry loads this module.
 */

/** Herdr is not installed, or its session server has not started yet. */
export const HERDR_NOT_READY_NEXT_STEP =
  'Overdeck gets it ready by itself. Try again when Home shows that setup is done.';

/** The session server ran before and does not answer now; the dashboard starts it again when it starts. */
export const HERDR_DOWN_NEXT_STEP = 'Restart Overdeck to start it again.';

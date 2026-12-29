import type { DerivedIssueState } from '../../types';

/** PAN-7978: why a start failed, in plain words, and what to do. The raw text stays available beside it. */
export interface StartProblem {
  text: string;
  todo: string;
}

const NOT_ANSWERED: StartProblem = { text: 'Overdeck did not answer.', todo: 'Check that it is running, then start again.' };
const UNKNOWN: StartProblem = { text: 'Something went wrong while starting.', todo: 'Start again. If it fails again, read the report.' };

/** The server's text when it finds no plan: the next start plans first. */
export const NO_PLAN = /no workspace xbrief/i;

/** The first match wins. */
const PROBLEMS: ReadonlyArray<[RegExp, StartProblem]> = [
  [/uncommitted changes/i, { text: 'There are unsaved changes from earlier work.', todo: 'Open Advanced and decide what to keep.' }],
  [/is not healthy|did not become healthy/i, { text: "The task's containers did not come up.", todo: 'Start again in a minute.' }],
  [/creation failed|create workspace/i, { text: 'Overdeck could not prepare the code.', todo: 'Start again. If it fails again, read the report.' }],
  [/authentication|re-authenticate/i, { text: 'The coding agent is not signed in.', todo: 'Sign in under Settings, then start again.' }],
  [/overdeck restarted/i, { text: 'Overdeck restarted during the start.', todo: 'Start again.' }],
  [NO_PLAN, { text: 'There is no plan yet.', todo: 'Start again. Overdeck plans it first.' }],
];

/** `raw` is null when the request itself failed. */
export function startProblem(raw: string | null): StartProblem {
  if (raw === null) return NOT_ANSWERED;
  return PROBLEMS.find(([pattern]) => pattern.test(raw))?.[1] ?? UNKNOWN;
}

/** The failed start that the server knows of: one of the operator, or work that never started after planning. */
export function recordedStartFailure(derived: DerivedIssueState | undefined): { raw: string; at: number } | null {
  if (derived?.start?.phase === 'failed') return { raw: derived.start.reason ?? '', at: Date.parse(derived.start.at) };
  if (derived?.workStart?.status === 'not-started') return { raw: derived.workStart.error ?? '', at: Date.parse(derived.workStart.at) };
  return null;
}

import type { DerivedIssueState } from '../../types';

/** PAN-7978: why a start failed, in plain words, and what to do. The raw text stays available beside it. */
export interface StartProblem {
  text: string;
  todo: string;
}

const NOT_ANSWERED: StartProblem = { text: 'Overdeck did not answer.', todo: 'Check that it is running, then start again.' };
/** The issue's page is the drawer or the issue tab: each of them shows the report. */
const READ_REPORT = "Start again. If it fails again, read the report on the issue's page.";
const UNKNOWN: StartProblem = { text: 'Something went wrong while starting.', todo: READ_REPORT };

/** The server's text when it finds no plan: the next start asks how to plan. */
export const NO_PLAN = /no workspace xbrief/i;

/** The longest text of the server that is shown as the reason. */
const REASON_LIMIT = 200;

/** Why a start did not happen. `raw` is the text of the server, or null when nothing answered. */
export class StartFailure extends Error {
  constructor(readonly raw: string | null, readonly hint?: string) {
    super(raw ?? 'no answer');
  }
}

/** The first match wins. */
const PROBLEMS: ReadonlyArray<[RegExp, StartProblem]> = [
  [/uncommitted changes/i, { text: 'There are unsaved changes from earlier work.', todo: "Commit or discard them in the issue's folder, then start again." }],
  // Before the containers: the server's text for a full network pool says both.
  [/fully subnetted/i, { text: 'Docker has no free network for this task.', todo: 'Stop the containers of a task that no agent works on, then start again.' }],
  [/is not healthy|did not become healthy/i, { text: "The task's containers did not come up.", todo: 'Start again in a minute.' }],
  // PAN-8091: the refusal of `plainFolderBuildRefusal`.
  [/building needs a git repository/i, { text: 'This project is a folder without Git.', todo: 'Make the folder a Git repository with a first commit, then start again. You can plan the issue now.' }],
  [/creation failed|create workspace/i, { text: 'Overdeck could not prepare the code.', todo: READ_REPORT }],
  [/authentication|re-authenticate/i, { text: 'The coding agent is not signed in.', todo: 'Sign in under Settings, then start again.' }],
  [/overdeck restarted/i, { text: 'Overdeck restarted during the start.', todo: 'Start again.' }],
  [NO_PLAN, { text: 'There is no plan yet.', todo: 'Start again. Overdeck plans it first.' }],
];

/**
 * `raw` is null when the request itself failed. A text that the table does not know is its own reason, when it is one
 * short line, and `hint` is the next step that the server gave with it.
 */
export function startProblem(raw: string | null, hint?: string): StartProblem {
  if (raw === null) return NOT_ANSWERED;
  const known = PROBLEMS.find(([pattern]) => pattern.test(raw))?.[1];
  if (known) return known;
  const reason = raw.trim();
  // Nothing was said, so there is no report to read.
  if (reason === '') return { text: UNKNOWN.text, todo: hint?.trim() || 'Start again.' };
  const readable = reason.length <= REASON_LIMIT && !reason.includes('\n');
  return { text: readable ? reason : UNKNOWN.text, todo: hint?.trim() || UNKNOWN.todo };
}

/** The failed start that the server knows of: one of the operator, or work that never started after planning. */
export function recordedStartFailure(derived: DerivedIssueState | undefined): { raw: string; at: number } | null {
  if (derived?.start?.phase === 'failed') return { raw: derived.start.reason ?? '', at: Date.parse(derived.start.at) };
  if (derived?.workStart?.status === 'not-started') return { raw: derived.workStart.error ?? '', at: Date.parse(derived.workStart.at) };
  return null;
}

/**
 * PAN-7746: why a project could not be checked, and the one step that helps, in
 * words. The server names the kind (`ProjectFreshness.problem`).
 */
import type { CheckProblem, CheckProblemKind } from '@overdeck/contracts';

export type ProblemControl = 'github-settings' | 'tracker-settings' | 'sleep';

export interface ProblemWords {
  why: string;
  step: string;
  /** The button that takes the step, when there is one. */
  control: ProblemControl | null;
}

const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

/** `about` inside a sentence; `subject` begins one, and a repository keeps its own letters. */
interface Told { about: string; subject: string; key: string; reason: string }
type Words = (told: Told) => ProblemWords;

const WORDS: Record<CheckProblemKind, Words> = {
  'signed-out': () => ({ why: 'GitHub is not signed in on this computer.', step: 'Run gh auth login in a terminal, then Refresh now.', control: null }),
  sso: ({ about }) => ({ why: `The organization of ${about} asks for single sign-on.`, step: 'Run gh auth refresh -h github.com, then Refresh now.', control: null }),
  'no-access': ({ about }) => ({ why: `The GitHub account of this computer may not read ${about}.`, step: 'Give it access.', control: 'github-settings' }),
  'not-found': ({ about }) => ({ why: `GitHub does not show ${about}: it is gone, or hidden from this account.`, step: 'Correct its name in projects.yaml, or get access.', control: 'github-settings' }),
  'no-repository': ({ key }) => ({ why: 'No GitHub repository was found for its issues.', step: `Set github_repo or tracker for ${key} in projects.yaml.`, control: null }),
  'too-many-pull-requests': ({ subject }) => ({ why: `${subject} has more than 1000 open pull requests, too many to track.`, step: 'If you do not work in it, put it to sleep.', control: 'sleep' }),
  'tracker-refused': ({ subject }) => ({ why: `${subject} refused the key.`, step: 'Check the key.', control: 'tracker-settings' }),
  other: ({ reason }) => ({ why: sentence(`The last check failed: ${reason}`), step: 'Overdeck tries again by itself.', control: null }),
};

export function problemWords({ kind, reason, about }: CheckProblem, key: string): ProblemWords {
  // A newer server can know a kind that this page does not.
  return (WORDS[kind] ?? WORDS.other)({ about: about ?? 'this repository', subject: about ?? 'This repository', key, reason });
}

/**
 * The four steps that answer a call for help (PAN-8315), read from what is really there: the checks of
 * the server, its install jobs, and the sign-in of the program that the first message goes to.
 */
import type { GetSetUpReport } from '../setUpReport';
import { isAtWork, type SetupInstallTargets } from '../useSetupInstalls';
import { firstProgram } from './simpleAccount';
import { PARTS } from './troubleLine';

export const JOB_WAITS = { offline: 'Waits for the network', 'low-data': 'Waits, because this connection may cost money' } as const;

export interface HelpStep {
  label: string;
  state: string;
  button?: { label: string; does: 'install' | 'everything' };
}

export interface HelpSteps {
  steps: HelpStep[];
  /** What the one button under the steps is for. */
  next: 'account' | 'make';
}

export interface HelpFacts {
  report: GetSetUpReport | undefined;
  /** Null until the server answered. */
  targets: SetupInstallTargets | null;
  /** The dashboard has not decided yet what it gets by itself. */
  starting: boolean;
}

function partsStep({ report, targets, starting }: HelpFacts): Omit<HelpStep, 'label'> {
  const parts = PARTS.flatMap((part) => targets?.[part] ?? []);
  const waitsFor = (reason: 'offline' | 'low-data') => parts.some(({ job }) => job.state === 'waiting' && job.reason === reason);
  const incomplete = !report || report.checks.some((check) => check.required && !check.found) || report.backend?.available === false;

  if (parts.some(({ job }) => job.state === 'failed')) return { state: 'Did not work', button: { label: 'Try again', does: 'install' } };
  if (waitsFor('offline')) return { state: JOB_WAITS.offline };
  if (waitsFor('low-data')) return { state: JOB_WAITS['low-data'], button: { label: 'Get them now', does: 'install' } };
  // Each start also runs jobs that find everything there. Those count only while something is missing.
  if (starting || !report || parts.some((part) => isAtWork(part) || (incomplete && part.job.state === 'running'))) return { state: 'On the way' };
  if (incomplete) return { state: 'Something is missing', button: { label: 'Show what is missing', does: 'everything' } };
  return { state: 'Done' };
}

export function helpSteps(facts: HelpFacts): HelpSteps {
  const parts = partsStep(facts);
  const program = firstProgram(facts.report);
  // A failed check of the programs says nothing about the account.
  const unknown = facts.report !== undefined && (program === undefined || (program.signIn === 'unchecked' && program.installed));
  const signedIn = program?.signIn === 'ok';
  const account = signedIn ? 'Done' : unknown ? 'Could not be checked' : parts.state === 'Done' ? 'Next' : 'After that';
  return {
    steps: [
      { label: 'Overdeck is on this computer', state: 'Done' },
      { label: 'Overdeck has its parts', ...parts },
      { label: 'Sign in to your account', state: account },
      // Before the parts are there, the button below already leads to the box: an early message is kept.
      { label: 'Say what you want to make', state: signedIn || unknown ? 'Next' : account === 'Next' ? 'After that' : 'You can do this now' },
    ],
    next: account === 'Next' ? 'account' : 'make',
  };
}

/** The parts whose job the button of the step starts again. */
export const partsToGet = (targets: SetupInstallTargets | null) =>
  PARTS.filter((part) => {
    const job = targets?.[part]?.job;
    return job?.state === 'failed' || (job?.state === 'waiting' && job.reason === 'low-data');
  });

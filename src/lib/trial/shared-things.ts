/**
 * What a trial of the first day must not touch, because it belongs to the whole computer (PAN-8467, D-7 to D-9).
 * The doors themselves ask this module; it only knows the words, the sign-ins and the commands.
 */
import { isTrialProcess } from './identity.js';

export const TRIAL_CANNOT_SHOW = 'A trial cannot show this step here.';
export const TRIAL_SIGNED_IN_ALREADY = `You are signed in on this computer already. ${TRIAL_CANNOT_SHOW}`;

/**
 * Google and GitHub keep their sign-in in the keyring of the computer, and so does Claude on macOS. The others keep
 * it in a file below the home folder, and a trial has its own.
 */
export function signInBelongsToComputer(program: string, platform: NodeJS.Platform = process.platform): boolean {
  return program === 'agy' || program === 'gh' || (program === 'claude' && platform === 'darwin');
}

/** True in a trial for a sign-in of the computer: the readers then answer "signed out". */
export function isSignInHiddenFromTrial(
  program: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return signInBelongsToComputer(program, platform) && isTrialProcess(env);
}

/** What a peer says about the main dashboard means nothing in a trial, whose person never saw a second one. */
export function peerWords(words: string): string {
  return isTrialProcess() ? TRIAL_CANNOT_SHOW : words;
}

/** They start, stop or replace programs of the computer, or act on the ports of the Overdeck that started the trial. */
export const COMMANDS_REFUSED_IN_TRIAL: readonly string[] = [
  'up', 'down', 'restart', 'reload', 'shutdown', 'install', 'dev', 'tts', 'serve', 'update', 'tailscale',
];

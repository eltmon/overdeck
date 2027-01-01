/**
 * Why a trial of the first day does not start a sign-in or a sign-out that belongs to the whole computer
 * (PAN-8467, D-7). Every door that runs such a program asks this before it runs.
 */
import { execFile } from 'node:child_process';

import { agySaysSignedIn } from '../../../lib/antigravity-auth.js';
import { hasClaudeKeychainSignIn } from '../../../lib/claude-auth.js';
import { NO_SIGN_IN } from '../../../lib/user-access.js';
import { isSignInHiddenFromTrial, TRIAL_CANNOT_SHOW, TRIAL_SIGNED_IN_ALREADY } from '../../../lib/trial/shared-things.js';

export interface TrialSignInDeps {
  platform: NodeJS.Platform;
  /** Only reads, and never the sign-in itself into a variable. `path`: the program. */
  isSignedIn: (program: string, path: string) => Promise<boolean>;
}

/** By its exit code. Without the stand-in token of a home with no sign-in, `gh` asks the keyring. */
function ghSaysSignedIn(path: string): Promise<boolean> {
  const env: NodeJS.ProcessEnv = { ...process.env, OVERDECK_GH_METERED: '1' };
  if (env.GH_TOKEN === NO_SIGN_IN) delete env.GH_TOKEN;
  return new Promise((resolve) => {
    execFile(path, ['auth', 'token', '--hostname', 'github.com'], { env, timeout: 10_000, windowsHide: true }, (error) => resolve(error === null));
  });
}

async function isSignedIn(program: string, path: string): Promise<boolean> {
  switch (program) {
    case 'agy': return agySaysSignedIn(path);
    case 'gh': return ghSaysSignedIn(path);
    case 'claude': return hasClaudeKeychainSignIn();
    default: return false;
  }
}

/** The words for the person, or null: not in a trial, or the trial keeps this sign-in in its own folder. */
export async function trialSignInRefusal(
  program: string,
  path: string,
  { platform = process.platform, isSignedIn: signedIn = isSignedIn }: Partial<TrialSignInDeps> = {},
): Promise<string | null> {
  if (!isSignInHiddenFromTrial(program, platform)) return null;
  return await signedIn(program, path).catch(() => false) ? TRIAL_SIGNED_IN_ALREADY : TRIAL_CANNOT_SHOW;
}

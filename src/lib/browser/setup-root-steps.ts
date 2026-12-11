/**
 * Root-only browser host steps, planned without running Overdeck as root (PAN-6336, PRD §5.8).
 *
 * `pan install` in a terminal finishes the Linux host setup that `pan browser setup` leaves to
 * root: the AppArmor profile, shared libraries and fonts. Running `sudo pan browser setup` would
 * make root execute Overdeck's JavaScript, which a per-user install leaves writable by the user.
 * So this module only plans system-tool invocations (`install`, `apparmor_parser`, `apt-get`)
 * for the caller to run through sudo. It makes the same decisions as `runSetup`'s root branch,
 * through the helpers `setup.ts` exports, and runs as the normal user: reading the profile and
 * `apt-cache policy` need no root. Nothing here executes the Chromium binary or any file the user
 * can write.
 */
import { APPARMOR_PROFILE_PATH, apparmorProfile } from './preview-browser-host.js';
import {
  type BrowserSetupDeps,
  type BrowserSetupResult,
  chooseDebianPackages,
  FONT_PACKAGES,
  profileNeedsWrite,
} from './setup.js';

export type RootStep =
  | { readonly kind: 'install-file'; readonly describe: string; readonly path: string; readonly text: string }
  | { readonly kind: 'run'; readonly describe: string; readonly command: string; readonly args: readonly string[] };

export interface RootPlan {
  readonly steps: readonly RootStep[];
  /** Set when root work is needed but cannot be planned (no apt-get): the sentence to show. */
  readonly unsupported: string | null;
}

const APT_INSTALL = ['install', '-y', '--no-install-recommends'] as const;

/** The root-only steps an unprivileged setup run reported, in the order root setup runs them. */
export async function planRootSteps(
  executable: string,
  result: BrowserSetupResult,
  deps: Pick<BrowserSetupDeps, 'readFile' | 'capture' | 'exists'>,
): Promise<RootPlan> {
  const steps: RootStep[] = [];

  if (result.sandboxBlocked) {
    const wanted = apparmorProfile(executable);
    if (profileNeedsWrite(await deps.readFile(APPARMOR_PROFILE_PATH), wanted)) {
      steps.push({
        kind: 'install-file',
        describe: `write the AppArmor profile at ${APPARMOR_PROFILE_PATH}`,
        path: APPARMOR_PROFILE_PATH,
        text: wanted,
      });
    }
    steps.push({
      kind: 'run',
      describe: 'load the AppArmor profile',
      command: 'apparmor_parser',
      args: ['-r', APPARMOR_PROFILE_PATH],
    });
  }

  const needsLibraries = result.missingLibraries.length > 0;
  if (!needsLibraries && !result.needsFonts) return { steps, unsupported: null };

  if (!(await deps.exists('/usr/bin/apt-get'))) {
    const missing = [
      ...(needsLibraries ? [result.missingLibraries.join(', ')] : []),
      ...(result.needsFonts ? ['fontconfig and system fonts'] : []),
    ].join(' and ');
    return { steps, unsupported: `Overdeck's browser is missing ${missing}. Install them with your package manager.` };
  }

  steps.push({ kind: 'run', describe: 'refresh the package lists', command: 'apt-get', args: ['update'] });
  if (needsLibraries) {
    steps.push({
      kind: 'run',
      describe: "install the browser's libraries",
      command: 'apt-get',
      args: [...APT_INSTALL, ...(await chooseDebianPackages(deps))],
    });
  }
  if (result.needsFonts) {
    steps.push({
      kind: 'run',
      describe: "install the browser's fonts",
      command: 'apt-get',
      args: [...APT_INSTALL, ...FONT_PACKAGES],
    });
  }
  return { steps, unsupported: null };
}

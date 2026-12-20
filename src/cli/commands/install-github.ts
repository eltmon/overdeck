/**
 * The optional `pan install` step that connects GitHub (PAN-6896 WI-17). It asks on a TTY while
 * the dashboard runs, default Yes, and then runs the same function as `pan github connect`.
 * Everything else prints one line. It never fails the install: without an App, Overdeck keeps
 * using the gh login.
 */
import inquirer from 'inquirer';
import type { GitHubAppSetupState } from '@overdeck/contracts';
import type { FileManagerInstallSpinner } from './install-file-manager.js';

export interface SetupGitHubOptions {
  skip?: boolean;
  /** False in CI and in a piped `pan install`; a prompt there would hang the install. */
  isTty: boolean;
  spinner: FileManagerInstallSpinner;
  readState?: () => Promise<GitHubAppSetupState>;
  dashboardAnswers?: () => Promise<boolean>;
  confirm?: () => Promise<boolean>;
  /** The exit code of `pan github connect`. */
  connect?: () => Promise<number>;
}

const LATER = 'Connect GitHub later with: pan github connect (after pan up)';

async function defaultReadState(): Promise<GitHubAppSetupState> {
  return (await import('../../lib/github-app-credential-store.js')).readSetupState();
}

async function defaultDashboardAnswers(): Promise<boolean> {
  const { callDashboard } = await import('./dashboard-call.js');
  try {
    return (await callDashboard('/api/github/app', { method: 'GET', signal: AbortSignal.timeout(5_000) })).ok;
  } catch {
    return false;
  }
}

async function defaultConfirm(): Promise<boolean> {
  const answer = await inquirer.prompt([{ type: 'confirm', name: 'connect', message: 'Connect GitHub now?', default: true }]);
  return Boolean(answer.connect);
}

async function defaultConnect(): Promise<number> {
  return (await import('./github.js')).runGitHubConnect();
}

export async function setupGitHubForInstall(options: SetupGitHubOptions): Promise<void> {
  const { spinner } = options;
  if (options.skip) {
    spinner.info('Skipping the GitHub setup (--skip-github)');
    return;
  }
  try {
    const state = await (options.readState ?? defaultReadState)();
    if (state !== 'none') {
      spinner.info(state === 'connected' ? 'GitHub App is connected' : 'GitHub App setup is not finished. See: pan github status');
      return;
    }
    if (!options.isTty || !(await (options.dashboardAnswers ?? defaultDashboardAnswers)())) {
      spinner.info(LATER);
      return;
    }
    if (!(await (options.confirm ?? defaultConfirm)())) {
      spinner.info(LATER);
      return;
    }
    if (await (options.connect ?? defaultConnect)() === 0) spinner.succeed('GitHub App is connected');
    else spinner.warn('GitHub is not connected. Try again with: pan github connect');
  } catch (error) {
    spinner.warn(`GitHub is not connected: ${error instanceof Error ? error.message : String(error)}. Try again with: pan github connect`);
  }
}

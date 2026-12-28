/**
 * PAN-7768: a dashboard starts a tmux server on a socket of its own home, and that server is no child of it. So a test that
 * starts a dashboard ends the server too, or it runs until the machine is switched off: 561 of them on 2026-12-28.
 *
 * The mark in the home says which process the home belongs to. A run that was killed hard ends nothing, and the next run
 * finds its servers by the mark of a dead process (`tests/playwright-global-setup.ts`).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_INSTANCE_NAME, managedInstanceName } from '../../src/lib/instance-name.js';

const MARK = 'test-owner.pid';

function assertTestHome(home: string): string {
  const socket = managedInstanceName(home);
  if (socket === DEFAULT_INSTANCE_NAME) throw new Error(`${home} is the home of the machine's own dashboard, not of a test`);
  return socket;
}

/** Ends the tmux server of a dashboard with this home. False when one may still run. Never the one of the machine's own dashboard. */
export function endTmuxServer(home: string): boolean {
  const socket = assertTestHome(home);
  try {
    execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore', timeout: 5_000 });
    return true;
  } catch (error) {
    // Exit 1: none runs. ENOENT: there is no tmux. Anything else, such as the time limit, says nothing.
    const { status, code } = error as { status?: number | null; code?: string };
    return status === 1 || code === 'ENOENT';
  }
}

/** The homes of this process whose dashboard may have started a server. */
const owned = new Set<string>();
/** For a test that ends without `removeTestHome()`. A process that is killed does not get here. */
const endOwned = (): void => { for (const home of owned) endTmuxServer(home); };

/** Call it before a dashboard starts with this home, also before it starts again. */
export function ownTestHome(home: string): void {
  assertTestHome(home);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, MARK), String(process.pid));
  if (owned.size === 0) process.once('exit', endOwned);
  owned.add(home);
}

/** Ends the tmux server of the home, and removes the home. One whose server may still run stays, so that the next run finds it. */
export function removeTestHome(home: string): void {
  if (!endTmuxServer(home)) return;
  owned.delete(home);
  if (owned.size === 0) process.removeListener('exit', endOwned);
  rmSync(home, { recursive: true, force: true });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** The process that the mark names; null without a mark, also when another run removes the home in this moment. */
function ownerOf(home: string): number | null {
  try {
    const pid = Number(readFileSync(join(home, MARK), 'utf-8'));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** The homes of the tmux servers in a listing of `ps`, which were started with the config file of a home. */
export function homesOfTmuxServers(listing: string): string[] {
  const homes = listing.split('\n').flatMap((line) => {
    const home = /\btmux -L overdeck-[0-9a-f]{8} -f (.+?)\/tmux\/overdeck\.tmux\.conf(?: |$)/.exec(line)?.[1];
    return home ? [home] : [];
  });
  return [...new Set(homes)];
}

function listProcesses(): string {
  try {
    return execFileSync('ps', ['-axww', '-o', 'args='], { encoding: 'utf-8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return '';
  }
}

/** Ends what a killed run left: servers of a home with the mark of a process that is dead. Gives the sockets it ended. */
export function endLeftTmuxServers(listing: string = listProcesses()): string[] {
  return homesOfTmuxServers(listing).flatMap((home) => {
    const pid = ownerOf(home);
    if (pid === null || isAlive(pid) || !endTmuxServer(home)) return [];
    rmSync(home, { recursive: true, force: true });
    return [managedInstanceName(home)];
  });
}

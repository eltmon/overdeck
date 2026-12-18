import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

const SCRIPT = new URL('../../../scripts/anywhere/phone-sim-rig.sh', import.meta.url).pathname;
const REPO = new URL('../../..', import.meta.url).pathname;

function runRig(args: string[]) {
  return spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', cwd: REPO });
}

describe('phone-sim-rig.sh', () => {
  it('refuses without --rig', () => {
    const result = runRig(['tunnel']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--rig');
  });

  it('tunnel forwards both stand-in ports', () => {
    const result = runRig(['tunnel', '--rig', 'me@rig', '--dry-run']);
    expect(result.status).toBe(0);
    const sshLines = result.stdout.split('\n').filter((line) => line.startsWith('+ ssh'));
    expect(sshLines).toHaveLength(1);
    expect(sshLines[0]).toContain('-R 8790:127.0.0.1:8790');
    expect(sshLines[0]).toContain('-R 8791:127.0.0.1:8791');
    expect(sshLines[0]).toContain('me@rig');
  });

  it('build bakes the stand-in URLs into the phone bundle', () => {
    const result = runRig(['build', '--rig', 'me@rig', '--dry-run']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('VITE_OVERDECK_ACCOUNT_URL=http://127.0.0.1:8791');
    expect(result.stdout).toContain('VITE_OVERDECK_DIRECTORY_URL=http://127.0.0.1:8790');
    expect(result.stdout).toContain('VITE_OVERDECK_DEBUG_ERRORS=1');

    const rsyncLines = result.stdout.split('\n').filter((line) => line.includes('rsync'));
    expect(rsyncLines.length).toBeGreaterThan(0);
    for (const line of rsyncLines) {
      expect(line).toContain('me@rig:overdeck-phone-sim/');
      expect(line).not.toContain('overdeck-mobile/');
    }
  });

  it('push seals with the extension\'s keys', () => {
    const result = runRig(['push', '--rig', 'me@rig', '--dry-run']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('seal-apns.mjs');
    expect(result.stdout).toContain('--tap-keys');
    expect(result.stdout).toContain('--machine 50430000-0000-4000-8000-000000005043');
    expect(result.stdout).toContain('me@rig:overdeck-phone-sim/push.apns');
    expect(result.stdout).not.toContain('simctl push');
  });
});

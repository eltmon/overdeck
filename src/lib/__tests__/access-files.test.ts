/** PAN-7858 WI-1: files that can hold a key, a password or a sign-in are named by their real path. */
import { describe, expect, it } from 'vitest';

import { isAccessFile } from '../access-files.js';

const overdeckHomes = ['/srv/overdeck-home'];
const check = (path: string) => isAccessFile(path, { overdeckHomes });

describe('isAccessFile', () => {
  it.each([
    // A home folder, and a copy of one on another disk.
    '/mnt/data/.ssh/config',
    '/mnt/backup/home/me/.gnupg/pubring.kbx',
    '/mnt/backup/home/me/.config/google-chrome-beta/Default/Cookies',
    '/mnt/backup/home/me/.docker/config.json',
    '/mnt/backup/home/me/.config/gh/hosts.yml',
    '/mnt/backup/home/me/.git-credentials',
    '/mnt/backup/home/me/.claude.json',
    '/mnt/backup/home/me/.claude/.credentials.json',
    '/mnt/backup/home/me/.overdeck.env.bak',
    '/mnt/backup/HOME/ME/.SSH/notes.md',
    // Overdeck homes, by their path and by their name.
    '/srv/overdeck-home/credentials/a.txt',
    '/srv/overdeck-home/gh/hosts.yml',
    '/mnt/backup/home/me/.overdeck/internal-token',
    '/mnt/backup/home/me/.overdeck/gh/hosts.yml',
    // Names.
    '/mnt/data/app/.env',
    '/mnt/data/app/.env.production',
    '/mnt/data/app/.envrc',
    '/mnt/data/app/auth.json',
    '/mnt/data/app/oauth_creds.json',
    '/mnt/data/app/server.pem',
    '/mnt/data/app/ID_ED25519',
    '/mnt/data/app/client_secret.json',
    // The kernel's folders.
    '/proc/self/environ',
    '/sys/kernel/notes',
    '/dev/fd/3',
  ])('protects %s', (path) => {
    expect(check(path)).toBe(true);
  });

  it.each([
    '/mnt/data/report.md',
    '/mnt/data/app/.env.example',
    '/mnt/data/app/package.json',
    '/mnt/data/ssh/notes.md',
    '/mnt/data/.config/notes.md',
    '/srv/overdeck-home/logs/server.log',
    '/srv/overdeck-home-2/credentials/a.txt',
    '/dev/shm/report.md',
    '/processes/report.md',
  ])('does not protect %s', (path) => {
    expect(check(path)).toBe(false);
  });
});

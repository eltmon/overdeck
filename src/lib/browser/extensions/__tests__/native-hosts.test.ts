import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  describeNativeHosts,
  linkNativeHosts,
  NATIVE_MESSAGING_WINDOWS_MESSAGE,
  nativeHostManifestFolders,
  parseNativeHostManifest,
  type NativeHostEnvironment,
} from '../native-hosts.js';

// PAN-6048 WI-9: native-messaging host manifests copied into the partition (D-18).

const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const B = 'nngceckbapebfimnlniiiahkandclblb';

describe('native messaging hosts (PAN-6048 §5.7)', () => {
  let home: string;
  let env: NativeHostEnvironment;
  let partition: string;
  let program: string;

  const hostText = (name: string, allowed: readonly string[]) =>
    JSON.stringify({ name, description: 'Echo host', path: program, type: 'stdio', allowed_origins: allowed.map((id) => `chrome-extension://${id}/`) });

  const writeHost = async (folder: string, name: string, allowed: readonly string[]) => {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${name}.json`), hostText(name, allowed));
  };

  const linked = async () => readdir(join(partition, 'NativeMessagingHosts')).catch(() => [] as string[]);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-6048-native-'));
    env = { platform: 'linux', homeDir: home, extensionsDir: join(home, '.overdeck/browser/extensions') };
    partition = join(home, '.overdeck/browser/profiles/default');
    program = join(home, 'bin/echo-host');
    await mkdir(join(home, 'bin'), { recursive: true });
    await writeFile(program, '#!/bin/sh\n');
    await chmod(program, 0o755);
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('copies a Chrome host manifest that allows an enabled extension into the partition', async () => {
    await writeHost(join(home, '.config/google-chrome/NativeMessagingHosts'), 'com.example.echo', [A]);
    expect(await linkNativeHosts(partition, [A], env)).toEqual(['com.example.echo']);
    expect(await readFile(join(partition, 'NativeMessagingHosts/com.example.echo.json'), 'utf8')).toBe(hostText('com.example.echo', [A]));
  });

  it('writes nothing for a disabled extension and removes a copy it wrote earlier', async () => {
    await writeHost(join(home, '.config/google-chrome/NativeMessagingHosts'), 'com.example.echo', [A]);
    expect(await linkNativeHosts(partition, [B], env)).toEqual([]);
    expect(await linked()).toEqual([]);

    await linkNativeHosts(partition, [A], env);
    expect(await linked()).toContain('com.example.echo.json');
    await linkNativeHosts(partition, [B], env);
    expect(await linked()).not.toContain('com.example.echo.json');
  });

  it('never overwrites or removes a host file it did not write', async () => {
    await writeHost(join(home, '.config/google-chrome/NativeMessagingHosts'), 'com.example.echo', [A]);
    await writeHost(join(partition, 'NativeMessagingHosts'), 'com.example.echo', [B]);
    expect(await linkNativeHosts(partition, [A], env)).toEqual([]);
    await linkNativeHosts(partition, [], env);
    expect(await readFile(join(partition, 'NativeMessagingHosts/com.example.echo.json'), 'utf8')).toBe(hostText('com.example.echo', [B]));
  });

  it("prefers Overdeck's own folder and skips manifests with a missing program or a wrong name", async () => {
    const own = join(env.extensionsDir, 'NativeMessagingHosts');
    await mkdir(own, { recursive: true });
    await writeFile(join(own, 'com.example.echo.json'), JSON.stringify({ name: 'com.example.echo', description: 'x', path: join(home, 'missing'), type: 'stdio', allowed_origins: [`chrome-extension://${A}/`] }));
    await writeHost(join(home, '.config/chromium/NativeMessagingHosts'), 'com.example.echo', [A]);
    await writeFile(join(own, 'com.example.other.json'), hostText('com.example.renamed', [A]));
    expect(await linkNativeHosts(partition, [A], env)).toEqual(['com.example.echo']);
    expect(await readFile(join(partition, 'NativeMessagingHosts/com.example.echo.json'), 'utf8')).toBe(hostText('com.example.echo', [A]));
  });

  it('follows $XDG_CONFIG_HOME and lists Chrome, Chromium and other browsers in order', () => {
    expect(nativeHostManifestFolders({ ...env, xdgConfigHome: '/xdg' }).slice(0, 4)).toEqual([
      join(env.extensionsDir, 'NativeMessagingHosts'),
      '/xdg/google-chrome/NativeMessagingHosts',
      '/xdg/chromium/NativeMessagingHosts',
      '/etc/opt/chrome/native-messaging-hosts',
    ]);
  });

  it('says native messaging is unavailable on Windows and links nothing there', async () => {
    const windows = { ...env, platform: 'win32' as const };
    expect(await describeNativeHosts(A, windows)).toEqual({ hosts: [], message: NATIVE_MESSAGING_WINDOWS_MESSAGE });
    expect(NATIVE_MESSAGING_WINDOWS_MESSAGE).toBe('Native messaging is not available on Windows in this release.');
    expect(await linkNativeHosts(partition, [A], windows)).toEqual([]);
  });

  it('describes the hosts an extension may use', async () => {
    await writeHost(join(home, '.config/google-chrome/NativeMessagingHosts'), 'com.example.echo', [A]);
    expect(await describeNativeHosts(A, env)).toEqual({ hosts: [{ name: 'com.example.echo', found: true }], message: null });
    expect(await describeNativeHosts(B, env)).toEqual({ hosts: [], message: null });
  });

  it("applies Chrome's manifest checks", () => {
    expect(parseNativeHostManifest(hostText('com.example.echo', [A]))?.name).toBe('com.example.echo');
    expect(parseNativeHostManifest(JSON.stringify({ name: 'Bad Name', description: 'x', path: '/p', type: 'stdio', allowed_origins: [] }))).toBeNull();
    expect(parseNativeHostManifest(JSON.stringify({ name: 'a', description: 'x', path: '/p', type: 'stdio', allowed_origins: ['chrome-extension://*/'] }))).toBeNull();
  });
});

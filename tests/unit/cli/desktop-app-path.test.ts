import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findInstalledDesktopApp } from '../../../src/cli/desktop-app-path.js';

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const CLI = '#!/usr/bin/env node\nconsole.log("overdeck");\n';

describe('findInstalledDesktopApp', () => {
  let tmp: string;
  let home: string;
  let root: string;

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'desktop-app-path-'));
    home = join(tmp, 'home');
    root = join(tmp, 'root');
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  async function put(path: string, content: string | Buffer): Promise<string> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return path;
  }

  async function link(path: string, target: string): Promise<string> {
    await mkdir(dirname(path), { recursive: true });
    await symlink(target, path);
    return path;
  }

  const find = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv = { HOME: home }) =>
    findInstalledDesktopApp({ platform, env, root });

  it('skips the overdeck CLI at every overdeck path', async () => {
    const cli = await put(join(tmp, 'lib', 'overdeck-cli.js'), CLI);
    await link(join(home, '.local', 'bin', 'overdeck'), cli);
    await link(join(root, 'usr', 'local', 'bin', 'overdeck'), cli);

    await expect(find('linux')).resolves.toBeNull();
  });

  it('finds the AppImage in ~/Applications behind the CLI', async () => {
    await put(join(home, '.local', 'bin', 'overdeck'), CLI);
    const appImage = await put(join(home, 'Applications', 'Overdeck-1.0.0.AppImage'), ELF);

    await expect(find('linux')).resolves.toBe(appImage);
  });

  it('accepts an AppImage named overdeck', async () => {
    const candidate = await put(join(home, '.local', 'bin', 'overdeck'), ELF);
    await expect(find('linux')).resolves.toBe(candidate);

    await rm(candidate);
    await link(candidate, await put(join(tmp, 'downloads', 'Overdeck-1.0.0.AppImage'), ELF));
    await expect(find('linux')).resolves.toBe(candidate);
  });

  it('accepts the unpacked app in /opt', async () => {
    const binary = await put(join(root, 'opt', 'overdeck', 'overdeck'), ELF);

    await expect(find('linux')).resolves.toBe(binary);
  });

  it('ignores a folder and a short file', async () => {
    await mkdir(join(home, '.local', 'bin', 'overdeck'), { recursive: true });
    await put(join(home, '.local', 'share', 'applications', 'overdeck'), ELF.subarray(0, 2));

    await expect(find('linux')).resolves.toBeNull();
  });

  it('keeps the existence check on macOS and Windows', async () => {
    const mac = await put(join(root, 'Applications', 'Overdeck.app', 'Contents', 'MacOS', 'Overdeck'), 'plain text');
    await expect(find('darwin')).resolves.toBe(mac);

    const localAppData = join(tmp, 'localappdata');
    const windows = await put(join(localAppData, 'Programs', 'overdeck', 'Overdeck.exe'), 'plain text');
    await expect(find('win32', { USERPROFILE: home, LOCALAPPDATA: localAppData })).resolves.toBe(windows);
  });
});

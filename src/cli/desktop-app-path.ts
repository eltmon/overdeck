/**
 * Finds the installed desktop app that `pan up` launches in place of the bare server.
 *
 * On Linux some of the places it checks are also where `npm install -g` puts the `overdeck` CLI
 * (`~/.local/bin/overdeck` with the install script, `/usr/local/bin/overdeck`), so a candidate
 * counts only when it is an ELF file: an AppImage or an unpacked Electron binary is one, the CLI
 * starts with `#!` (PAN-5557).
 */
import { access, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** False for anything that cannot be read as one: a missing file, a folder, a short file. */
async function isElfFile(path: string): Promise<boolean> {
  try {
    const handle = await open(path, 'r');
    try {
      const head = Buffer.alloc(ELF_MAGIC.length);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      return bytesRead === head.length && head.equals(ELF_MAGIC);
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

export async function findInstalledDesktopApp(host: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Prefix for the absolute system paths; tests pass a temporary folder. */
  root?: string;
}): Promise<string | null> {
  const { platform, env, root = '/' } = host;
  const home = env.HOME || env.USERPROFILE || '';
  const candidates: string[] = [];

  if (platform === 'linux') {
    // Installed AppImage or symlink in standard locations
    candidates.push(
      join(home, '.local', 'bin', 'overdeck'),
      join(home, '.local', 'share', 'applications', 'overdeck'),
      join(root, 'usr', 'local', 'bin', 'overdeck'),
      join(root, 'opt', 'overdeck', 'overdeck'),
    );
    // Glob-style: $HOME/Applications/Overdeck*.AppImage
    const appsDir = join(home, 'Applications');
    const names = await readdir(appsDir).catch(() => []);
    for (const name of names) {
      if (name.startsWith('Overdeck') && name.endsWith('.AppImage')) candidates.push(join(appsDir, name));
    }
  } else if (platform === 'darwin') {
    candidates.push(
      join(root, 'Applications', 'Overdeck.app', 'Contents', 'MacOS', 'Overdeck'),
      join(home, 'Applications', 'Overdeck.app', 'Contents', 'MacOS', 'Overdeck'),
    );
  } else if (platform === 'win32') {
    candidates.push(join(env.LOCALAPPDATA || '', 'Programs', 'overdeck', 'Overdeck.exe'));
  }

  const isApp = platform === 'linux' ? isElfFile : exists;
  for (const candidate of candidates) {
    if (await isApp(candidate)) return candidate;
  }
  return null;
}

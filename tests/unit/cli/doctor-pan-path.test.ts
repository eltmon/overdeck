/**
 * PAN-2630/PAN-7056 (WI-7): `pan doctor` reports whether `pan` resolves on
 * PATH — warn (not error) when it doesn't, since agents get it from the
 * launcher's own shim regardless. Ignores a temporary npx/npm-run
 * node_modules/.bin PATH entry, and treats an active startup line as the
 * fix even before the current shell has re-sourced it.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { checkPanOnPath } from '../../../src/cli/commands/doctor-pan-path.js';
import type { findExecutableOnPath } from '../../../src/lib/pan-cli-shim.js';

function fakeFind(dirsWithPan: Set<string>): typeof findExecutableOnPath {
  return (name: string, pathEnv: string | undefined) => {
    if (!pathEnv) return null;
    for (const segment of pathEnv.split(':')) {
      if (dirsWithPan.has(segment)) return join(segment, name);
    }
    return null;
  };
}

describe('checkPanOnPath', () => {
  it('reports ok with the resolved path when pan resolves in another persistent directory', async () => {
    const result = await checkPanOnPath({
      pathEnv: '/usr/local/bin:/h/cli-bin',
      shimDir: '/h/cli-bin',
      find: fakeFind(new Set(['/usr/local/bin'])),
      findLine: async () => null,
    });

    expect(result.status).toBe('ok');
    expect(result.message).toBe('/usr/local/bin/pan');
  });

  it('reports ok with "(Overdeck shim)" when pan resolves inside the shim dir and there is no startup line', async () => {
    const result = await checkPanOnPath({
      pathEnv: '/h/cli-bin:/usr/bin',
      shimDir: '/h/cli-bin',
      find: fakeFind(new Set(['/h/cli-bin'])),
      findLine: async () => null,
    });

    expect(result.status).toBe('ok');
    expect(result.message).toBe('/h/cli-bin/pan (Overdeck shim)');
  });

  it('reports ok naming the startup file and adds the open-a-new-terminal note when the shim is not yet on PATH', async () => {
    const result = await checkPanOnPath({
      pathEnv: '/usr/bin',
      home: '/h',
      shimDir: '/h/.overdeck/cli-bin',
      find: fakeFind(new Set(['/h/.overdeck/cli-bin'])),
      findLine: async () => ({ file: '/home/u/.bashrc', active: true }),
    });

    expect(result.status).toBe('ok');
    expect(result.message).toBe('/h/.overdeck/cli-bin/pan (Overdeck shim, added to PATH in /home/u/.bashrc); open a new terminal to use it');
  });

  it('reports ok naming the startup file without the note when the shim is already on PATH', async () => {
    const result = await checkPanOnPath({
      pathEnv: '/h/.overdeck/cli-bin:/usr/bin',
      home: '/h',
      shimDir: '/h/.overdeck/cli-bin',
      find: fakeFind(new Set(['/h/.overdeck/cli-bin'])),
      findLine: async () => ({ file: '/home/u/.bashrc', active: true }),
    });

    expect(result.status).toBe('ok');
    expect(result.message).toBe('/h/.overdeck/cli-bin/pan (Overdeck shim, added to PATH in /home/u/.bashrc)');
  });

  it('does not credit a non-default OVERDECK_HOME shim with the default home\'s startup line (PAN-7056 review)', async () => {
    const result = await checkPanOnPath({
      pathEnv: '/custom/cli-bin:/usr/bin',
      home: '/h',
      shimDir: '/custom/cli-bin',
      find: fakeFind(new Set(['/custom/cli-bin'])),
      // The real default home (~h/.zshenv) happens to have an active line —
      // it must not be credited to this unrelated custom shim directory.
      findLine: async () => ({ file: '/h/.zshenv', active: true }),
    });

    expect(result.status).toBe('ok');
    expect(result.message).toBe('/custom/cli-bin/pan (Overdeck shim)');
    expect(result.message).not.toContain('added to PATH');
  });

  it('reports warn when the only startup-file mention is commented out', async () => {
    const result = await checkPanOnPath({
      pathEnv: '/usr/bin',
      shimDir: '/h/cli-bin',
      find: fakeFind(new Set()),
      findLine: async () => ({ file: '/home/u/.zshrc', active: false }),
    });

    expect(result.status).toBe('warn');
    expect(result.message).toContain('/h/cli-bin');
  });

  it('reports warn naming the temporary copy and gives npx @overdeck/core install as a fix when pan is only in a node_modules/.bin segment', async () => {
    const npxBin = '/x/_npx/ab/node_modules/.bin';
    const result = await checkPanOnPath({
      pathEnv: `${npxBin}:/usr/bin`,
      shimDir: '/h/cli-bin',
      find: fakeFind(new Set([npxBin])),
      findLine: async () => null,
    });

    expect(result.status).toBe('warn');
    expect(result.message).toContain(`this run found only the temporary copy at ${npxBin}/pan`);
    expect(result.fix).toContain('npx @overdeck/core install');
    expect(result.fix).toContain('npm install -g @overdeck/core');
    expect(result.fix).toContain('npm link');
    expect(result.fix).toContain('export PATH="$PATH:/h/cli-bin"');
  });

  it('reports warn with the remedies and no temporary-copy note when pan is missing entirely', async () => {
    const result = await checkPanOnPath({
      pathEnv: '/usr/bin',
      shimDir: '/h/cli-bin',
      find: fakeFind(new Set()),
      findLine: async () => null,
    });

    expect(result.status).toBe('warn');
    expect(result.message).not.toContain('temporary copy');
    expect(result.fix).toContain('npx @overdeck/core install');
    expect(result.fix).toContain('export PATH="$PATH:/h/cli-bin"');
  });
});

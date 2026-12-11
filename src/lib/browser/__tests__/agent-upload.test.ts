import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { realpath as fsRealpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { BrowserCaller } from '../agent-caller.js';
import { AGENT_UPLOAD_MAX_BYTES, readUploadFiles } from '../agent-upload.js';

// PAN-6231: the files of an agent upload, read from a real tree.

const trees: string[] = [];
afterEach(() => {
  for (const tree of trees.splice(0)) rmSync(tree, { recursive: true, force: true });
});

/** `root` is the caller's only upload root, `outside` is beside it. */
function tree() {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'overdeck-upload-'));
  trees.push(base);
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(join(root, 'd'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'd', 'secret.txt'), 'inside the root');
  writeFileSync(join(outside, 'secret.txt'), 'outside the root');
  const caller: BrowserCaller = {
    kind: 'agent',
    agentId: 'agent-pan-1',
    agentKind: 'agent',
    label: 'PAN-1 · work',
    scopes: [{ kind: 'issue', issueId: 'PAN-1' }],
    projectKey: 'overdeck',
    uploadRoots: [root],
  };
  return { root, outside, caller };
}

/** Resolves like `realpath`, and replaces `root/d` with a link to `outside` once `file` is resolved. */
function swapAfterResolving(root: string, outside: string, file: string) {
  let swapped = false;
  return async (path: string) => {
    const resolved = await fsRealpath(path);
    if (path === file && !swapped) {
      swapped = true;
      renameSync(join(root, 'd'), join(root, 'd.real'));
      symlinkSync(outside, join(root, 'd'));
    }
    return resolved;
  };
}

describe.each([
  { name: 'with /proc/self/fd', procFd: true },
  { name: 'without /proc', procFd: false },
])('readUploadFiles $name', ({ procFd }) => {
  it('reads each file once, in order, with its base name', async () => {
    const { root, caller } = tree();
    writeFileSync(join(root, 'empty.bin'), '');
    const files = await readUploadFiles(caller, [join(root, 'd', 'secret.txt'), join(root, 'empty.bin')], { procFd });
    expect(files).toEqual([
      { name: 'secret.txt', mimeType: '', buffer: Buffer.from('inside the root') },
      { name: 'empty.bin', mimeType: '', buffer: Buffer.alloc(0) },
    ]);
  });

  it('names a file reached through a link inside the roots after the file itself', async () => {
    const { root, caller } = tree();
    symlinkSync(join(root, 'd', 'secret.txt'), join(root, 'link.txt'));
    await expect(readUploadFiles(caller, [join(root, 'link.txt')], { procFd })).resolves.toEqual([
      { name: 'secret.txt', mimeType: '', buffer: Buffer.from('inside the root') },
    ]);
  });

  it('refuses a file outside the roots, directly or through a link', async () => {
    const { root, outside, caller } = tree();
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
    symlinkSync(outside, join(root, 'out'));
    for (const path of [join(outside, 'secret.txt'), join(root, 'link.txt'), join(root, 'out', 'secret.txt')]) {
      await expect(readUploadFiles(caller, [path], { procFd })).rejects.toMatchObject({ code: 'browser_upload_path_denied' });
    }
  });

  it('refuses a file whose folder becomes a link out of the roots after the path was resolved', async () => {
    const { root, outside, caller } = tree();
    const file = join(root, 'd', 'secret.txt');
    await expect(readUploadFiles(caller, [file], { procFd, realpath: swapAfterResolving(root, outside, file) })).rejects.toMatchObject({
      code: 'browser_upload_path_denied',
    });
  });

  it('refuses a folder and a missing file with bad_request', async () => {
    const { root, caller } = tree();
    await expect(readUploadFiles(caller, [join(root, 'd')], { procFd })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(readUploadFiles(caller, [join(root, 'missing.txt')], { procFd })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('refuses files that reach the size limit together', async () => {
    const { root, caller } = tree();
    const half = join(root, 'half.bin');
    writeFileSync(half, '');
    truncateSync(half, AGENT_UPLOAD_MAX_BYTES / 2);
    linkSync(half, join(root, 'half-again.bin'));
    await expect(readUploadFiles(caller, [half, join(root, 'half-again.bin')], { procFd })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(readUploadFiles(caller, [half], { procFd })).resolves.toHaveLength(1);
  });

  it('reads any regular file for the operator', async () => {
    const { outside } = tree();
    const files = await readUploadFiles({ kind: 'operator', label: 'Operator' }, [join(outside, 'secret.txt')], { procFd });
    expect(files.map((file) => file.buffer.toString())).toEqual(['outside the root']);
  });
});

describe('readUploadFiles without /proc', () => {
  it('refuses a path that no longer names the opened file', async () => {
    const { root, caller } = tree();
    const file = join(root, 'd', 'secret.txt');
    writeFileSync(join(root, 'other.txt'), 'another file inside the root');
    let calls = 0;
    // The second resolution of the file, made after it is open, names a different file.
    const realpath = async (path: string) => (path === file && ++calls > 1 ? join(root, 'other.txt') : fsRealpath(path));
    await expect(readUploadFiles(caller, [file], { procFd: false, realpath })).rejects.toMatchObject({ code: 'browser_upload_path_denied' });
  });
});

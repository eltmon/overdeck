/** `untilDiskIsQuiet`: a file that is still closing is not a quiet disk. */
import { pbkdf2 } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { untilDiskIsQuiet } from '../../helpers/pass-time.js';

/** Work for one thread of the pool that file operations share. */
const occupyThread = (): Promise<void> => new Promise((resolve, reject) => {
  pbkdf2('password', 'salt', 200_000, 64, 'sha512', (error) => (error ? reject(error) : resolve()));
});

describe('untilDiskIsQuiet', () => {
  it('waits for a file handle that is closing behind other work', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pass-time-'));
    try {
      const handle = await open(join(directory, 'file'), 'w');
      const threads = Array.from({ length: Number(process.env['UV_THREADPOOL_SIZE'] ?? 4) }, occupyThread);
      let closed = false;
      const closing = handle.close().then(() => { closed = true; });
      await untilDiskIsQuiet();
      expect(closed).toBe(true);
      await Promise.all([closing, ...threads]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

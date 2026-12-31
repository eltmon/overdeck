/**
 * PAN-8307: the guard for file writes has its originals before it registers a mock, and names a function it did not get.
 * Nothing here, and no helper, imports `node:fs/promises` at the top: its first load has to happen inside the test.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

describe('the originals of the guard for file writes', () => {
  it('keeps the whole original when other imports start while it loads', async () => {
    vi.resetModules();
    let loaded = false;
    const first = import('node:fs/promises').finally(() => { loaded = true; });
    const others: Array<Promise<unknown>> = [];
    while (!loaded) {
      await null;
      others.push(import('node:fs/promises'));
      // Or the loop starves the load.
      if (others.length % 100 === 0) await new Promise((resolve) => { setImmediate(resolve); });
    }
    const { mkdir } = await first;
    await Promise.all(others);

    const folder = join(process.env.OVERDECK_HOME!, 'made-while-others-imported');
    await mkdir(folder, { recursive: true });
    expect(existsSync(folder)).toBe(true);
  });

  // Last: it replaces the mock of the guard.
  it('names the function that an incomplete module lacks, when the guard is set up', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('node:fs/promises');
    vi.doMock('node:fs/promises', () => ({ ...actual, mkdir: undefined }));
    vi.resetModules();

    await expect(import('../../setup/no-real-home-writes.js'))
      .rejects.toThrow('[test-guard] node:fs/promises has no function mkdir');
  });
});

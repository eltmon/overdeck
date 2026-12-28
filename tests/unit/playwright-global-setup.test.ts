/** PAN-7768: each run of the browser tests ends what a killed one left, before and after itself; outside CI it queues in between. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const order: string[] = [];
let left: string[][] = [];
let failsToRelease = false;
vi.mock('../helpers/test-tmux-servers.js', () => ({ endLeftTmuxServers: () => { order.push('look'); return left.shift() ?? []; } }));
vi.mock('../playwright-gate-admission.js', () => ({ default: async () => { order.push('admitted'); return async () => { order.push('released'); if (failsToRelease) throw new Error('no release'); }; } }));
const { default: setUp } = await import('../playwright-global-setup.js');

const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
beforeEach(() => {
  order.length = 0;
  left = [];
  said.mockClear();
});
afterEach(() => { vi.unstubAllEnvs(); });

it.each([['', ['look', 'admitted', 'released', 'look']], ['true', ['look', 'look']]])('with CI=%j it does %j', async (ci, expected) => {
  vi.stubEnv('CI', ci);
  await (await setUp({ workers: 1 }))();
  expect(order).toEqual(expected);
  expect(said).not.toHaveBeenCalled();
});

it('looks after the run also when the place in the queue cannot be given back', async () => {
  vi.stubEnv('CI', '');
  failsToRelease = true;
  try {
    await expect((await setUp({ workers: 1 }))()).rejects.toThrow('no release');
  } finally {
    failsToRelease = false;
  }
  expect(order).toEqual(['look', 'admitted', 'released', 'look']);
});

it('names what it ended', async () => {
  vi.stubEnv('CI', 'true');
  left = [['overdeck-0123abcd'], ['overdeck-4567abcd', 'overdeck-89ababcd']];
  await (await setUp({ workers: 1 }))();
  expect(said.mock.calls.flat()).toEqual([
    '[test-tmux] before the run: ended 1 tmux server(s) of a browser test that was killed: overdeck-0123abcd',
    '[test-tmux] after the run: ended 2 tmux server(s) of a browser test that was killed: overdeck-4567abcd, overdeck-89ababcd',
  ]);
});

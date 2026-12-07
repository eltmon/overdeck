import { BOT_PLATFORM_IDS } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { BOT_PLATFORMS } from '../botSnippets';

// PAN-6219 (D-10): the browser hand-off validates `?connect=` against the contracts list,
// so it must name exactly the Bots page's platforms, in the same order.
describe('bot platform ids', () => {
  it('match the contracts BOT_PLATFORM_IDS', () => {
    expect(BOT_PLATFORMS.map((entry) => entry.id)).toEqual([...BOT_PLATFORM_IDS]);
  });
});

/** PAN-8319 (D-4, D-18): the words for each kind of thing. */
import type { ThingKind } from '@overdeck/contracts';

interface ThingWords {
  making: string;
  ready: string;
  button: string;
  ideas: readonly [string, string];
}

export const THING_WORDS: Record<ThingKind, ThingWords> = {
  game: { making: 'Making your game…', ready: 'Your game is ready.', button: 'Play', ideas: ['Make it easier', 'Make it slower'] },
  page: { making: 'Making your page…', ready: 'Your page is ready.', button: 'Open', ideas: ['Make it darker', 'Make the words bigger'] },
  unknown: { making: 'Making it…', ready: 'It is ready.', button: 'Open', ideas: ['Make it simpler', 'Make it bigger'] },
};

export const CHANGING = 'Changing it…';
export const CHANGED = 'Done.';

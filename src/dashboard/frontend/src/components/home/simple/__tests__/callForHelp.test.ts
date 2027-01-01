/** PAN-8315 WI-4: which sentences Overdeck answers itself. */
import { describe, expect, it } from 'vitest';
import { isCallForHelp } from '../callForHelp';

describe('isCallForHelp', () => {
  it.each([
    'I need help', 'help', 'Help!', 'help me', 'some help, please', 'Can you help me set you up?', 'Please help me install this',
    'Help me to set this up', 'Hi, could you set me up?', "I don't know what to do", 'I don’t know what to do.', "I'm stuck",
    'How do I start?', 'How does this work?', 'What do I do now?', 'What should I do?', '  I  NEED\nhelp ',
  ])('a call for help: %s', (sentence) => expect(isCallForHelp(sentence)).toBe(true));

  it.each([
    'Make a page that helps people set up a tent', 'help me make a game', 'I need help with my garden page',
    'A game where you help a cat', 'install a clock on my page', '', '   ', '?', 'I want', 'A small game with a spaceship',
    'help me set up a shop', 'How do I start a garden?', 'please please please please please please please please please please please please help',
  ])('a wish: %s', (sentence) => expect(isCallForHelp(sentence)).toBe(false));
});

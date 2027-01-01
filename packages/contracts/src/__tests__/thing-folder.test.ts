import { describe, expect, it } from 'vitest';

import { thingOf } from '../thing-folder';

describe('thingOf', () => {
  it.each([
    ['/home/ada/Overdeck/Space game', 'Overdeck', 'Space game'],
    ['C:\\Users\\Jörg Test\\Overdeck\\first message', 'Overdeck', 'first message'],
    ['/Users/ada/Overdeck things/Space game 2', 'Overdeck things', 'Space game 2'],
    ['/home/ada/Overdeck things 2/x', 'Overdeck things 2', 'x'],
    ['/home/ada/Overdeck things 12/x', 'Overdeck things 12', 'x'],
  ])('reads %s', (cwd, parent, name) => {
    expect(thingOf({ cwd })).toEqual({ parent, name });
  });

  it.each([
    '/home/ada',
    '/home/ada/Overdeck',
    '/home/ada/Overdeck/Space game/Pictures',
    '/home/ada/overdeck/x',
    '/home/ada/Overdeck things 1/x',
    '/home/ada/Overdeck stuff/x',
    '/home/ada/My Overdeck/x',
    '/home/ada/Overdeck/..',
    '/home/ada/Projects/overdeck',
    'Overdeck/x',
  ])('is not a thing: %s', (cwd) => {
    expect(thingOf({ cwd })).toBeNull();
  });

  it('is never a thing with a project key or without a folder', () => {
    expect(thingOf({ cwd: '/home/ada/Overdeck/x', projectKey: 'game' })).toBeNull();
    expect(thingOf({ cwd: null })).toBeNull();
    expect(thingOf({})).toBeNull();
  });
});

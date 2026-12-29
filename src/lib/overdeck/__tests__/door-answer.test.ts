import { expect, it } from 'vitest';

import { knownNotTyped } from '../door-answer.js';

it.each([
  [{ deliveryUnknown: false }, true],
  [{ deliveryUnknown: false, mayHaveTyped: true }, false],
  [{ deliveryUnknown: true }, false],
  [{ error: 'Kimi session is still starting' }, false],
  [null, false],
])('knownNotTyped(%j) is %s', (body, expected) => {
  expect(knownNotTyped(body)).toBe(expected);
});

/** PAN-7177: the combined read gives nobody a status that its own route refuses them. */
import { describe, expect, it } from 'vitest';
import { PAGE_STATUS_NAMES } from '../../services/page-status.js';
import { pageStatusFor } from '../page-status.js';

const ALL = {
  revision: 4,
  feeds: Object.fromEntries(PAGE_STATUS_NAMES.map((name) => [name, {}])),
  ages: Object.fromEntries(PAGE_STATUS_NAMES.map((name) => [name, 0])),
  unanswered: [...PAGE_STATUS_NAMES],
};
/** The ones whose own routes ask for `read:state`; the rest are for the operator. */
const STATE = ['diskAlert', 'notificationPause', 'harnessAutoUpdate', 'network'];

describe('pageStatusFor', () => {
  it('gives the operator everything', () => {
    expect(pageStatusFor(ALL, ['admin'])).toEqual(ALL);
  });

  it('gives a reader of state only what those routes give, in each part of the answer', () => {
    const answer = pageStatusFor(ALL, ['read:state', 'read:conversations']);
    expect(Object.keys(answer.feeds)).toEqual(STATE);
    expect(Object.keys(answer.ages)).toEqual(STATE);
    expect(answer.unanswered).toEqual(STATE);
  });

  it('gives a caller without scopes nothing', () => {
    expect(pageStatusFor(ALL, [])).toEqual({ revision: 4, feeds: {}, ages: {}, unanswered: [] });
  });
});

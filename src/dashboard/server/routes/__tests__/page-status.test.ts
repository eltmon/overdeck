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
/** The ones whose own routes ask for one of these scopes; the rest are for the operator. */
const STATE = ['diskAlert', 'notificationPause', 'harnessAutoUpdate', 'network', 'githubApp', 'flywheelStatus'];
const CONVERSATIONS = ['conversations', 'scheduledMessages'];

describe('pageStatusFor', () => {
  it('gives the operator everything', () => {
    expect(pageStatusFor(ALL, ['admin'])).toEqual(ALL);
  });

  it.each([
    [['read:state'], STATE],
    [['read:conversations'], CONVERSATIONS],
    [['read:state', 'read:conversations'], PAGE_STATUS_NAMES.filter((name) => [...STATE, ...CONVERSATIONS].includes(name))],
  ])('gives a reader with %j only what those routes give, in each part of the answer', (scopes, names) => {
    const answer = pageStatusFor(ALL, scopes);
    expect(Object.keys(answer.feeds)).toEqual(names);
    expect(Object.keys(answer.ages)).toEqual(names);
    expect(answer.unanswered).toEqual(names);
  });

  it('gives a caller without scopes nothing', () => {
    expect(pageStatusFor(ALL, [])).toEqual({ revision: 4, feeds: {}, ages: {}, unanswered: [] });
  });
});

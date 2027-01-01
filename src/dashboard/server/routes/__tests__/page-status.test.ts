/** PAN-7177: the combined read gives nobody a status that its own route refuses them. */
import { describe, expect, it } from 'vitest';
import { PAGE_STATUS_NAMES, SMALL_PAGE_STATUS_NAMES } from '../../services/page-status.js';
import { pageStatusFor } from '../page-status.js';

const ALL = {
  revision: 4,
  feeds: Object.fromEntries(PAGE_STATUS_NAMES.map((name) => [name, {}])),
  ages: Object.fromEntries(PAGE_STATUS_NAMES.map((name) => [name, 0])),
  unanswered: [...PAGE_STATUS_NAMES],
};
/** The ones whose own routes ask for one of these scopes; the rest are for the operator. */
const STATE = ['diskAlert', 'notificationPause', 'harnessAutoUpdate', 'network', 'homeView', 'githubApp', 'flywheelStatus', 'projectFreshness'];
const CONVERSATIONS = ['waitingStart', 'conversations', 'scheduledMessages'];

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

  it('applies the same rule to the small answers alone (PAN-7440)', () => {
    const rows = <T>(value: T) => Object.fromEntries(SMALL_PAGE_STATUS_NAMES.map((name) => [name, value]));
    const small = { revision: 4, feeds: rows({}), ages: rows(0), unanswered: [...SMALL_PAGE_STATUS_NAMES] };
    expect(pageStatusFor(small, ['admin'])).toEqual(small);
    const { feeds, unanswered } = pageStatusFor(small, ['read:state']);
    expect(Object.keys(feeds)).toEqual(['diskAlert', 'notificationPause', 'harnessAutoUpdate', 'network', 'homeView']);
    expect(unanswered).toEqual(Object.keys(feeds));
    expect(Object.keys(pageStatusFor(small, ['read:conversations']).feeds)).toEqual(['waitingStart']);
  });

  it('gives a caller without scopes nothing', () => {
    expect(pageStatusFor(ALL, [])).toEqual({ revision: 4, feeds: {}, ages: {}, unanswered: [] });
  });
});

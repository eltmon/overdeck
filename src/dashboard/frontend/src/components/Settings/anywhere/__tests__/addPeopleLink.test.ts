/** PAN-7895: the address that opens Add people with the people of one place. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { addPeoplePath, openAddPeople, readAddPeopleLink, stripAddPeopleLink, useAddPeopleStore, type AddPeopleTarget } from '../addPeopleLink';

const openSection = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/settingsSection', () => ({ openSettingsSection: openSection }));

const SPACE: AddPeopleTarget = { provider: 'google-chat', workspaceId: '1001', place: 'AAQA_b-c' };
const CHANNEL: AddPeopleTarget = { provider: 'slack', workspaceId: 'T0123ABCD', place: 'C0WEB' };
const at = (path: string) => window.history.replaceState(null, '', path);

beforeEach(() => {
  openSection.mockReset();
  useAddPeopleStore.setState({ target: null });
});
afterEach(() => at('/'));

describe('the add-people address', () => {
  it.each([SPACE, CHANNEL])('is read as it was written: $provider', (target) => {
    at(addPeoplePath(target));
    expect(window.location.hash).toBe('#anywhere-integrations');
    expect(readAddPeopleLink()).toEqual(target);
  });

  it('holds the three ids and nothing else', () => {
    expect(addPeoplePath(CHANNEL)).toBe('/settings?add-people=slack&install=T0123ABCD&place=C0WEB#anywhere-integrations');
  });

  it.each([
    ['another page', '/activity?add-people=slack&install=T1&place=C0WEB'],
    ['no address', '/settings'],
    ['another provider', '/settings?add-people=linear&install=ws&place=C0WEB'],
    ['no install', '/settings?add-people=slack&place=C0WEB'],
    ['an install that is no id', '/settings?add-people=slack&install=a%2Fb&place=C0WEB'],
    ['no place', '/settings?add-people=slack&install=T1'],
    ['a place that is no channel', '/settings?add-people=slack&install=T1&place=U0ANN'],
    ['a place that is no space', '/settings?add-people=google-chat&install=1001&place=spaces%2FAAAA'],
  ])('is null for %s', (_name, path) => {
    at(path);
    expect(readAddPeopleLink()).toBeNull();
  });

  it('leaves the address bar without its parameters and keeps the rest', () => {
    at(`${addPeoplePath(SPACE).replace('#', '&x=1#')}`);
    stripAddPeopleLink();
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe('/settings?x=1#anywhere-integrations');
  });

  it('openAddPeople sets the target and shows the section; close forgets it', () => {
    openAddPeople(SPACE);
    expect(useAddPeopleStore.getState().target).toEqual(SPACE);
    expect(openSection).toHaveBeenCalledWith('anywhere-integrations');
    useAddPeopleStore.getState().close();
    expect(useAddPeopleStore.getState().target).toBeNull();
  });
});

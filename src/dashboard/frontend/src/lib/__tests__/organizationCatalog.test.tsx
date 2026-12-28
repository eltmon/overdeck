/** PAN-7686: names, links and words of the page that browses an organization. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CatalogProblemError, openOrganizationPage, organizationOf, problemWords, searchRepositories, type CatalogRepository } from '../organizationCatalog';

afterEach(() => window.history.replaceState(null, '', '/'));

describe('organizationOf', () => {
  it.each([
    ['acme', 'acme'], [' Acme-Labs ', 'Acme-Labs'],
    ['https://github.com/acme', 'acme'], ['github.com/acme/', 'acme'], ['https://github.com/orgs/acme/repositories', 'acme'],
    ['https://github.com/acme/widget/pull/7', 'acme'], ['git@github.com:acme/widget.git', 'acme'],
    ['', null], ['two words', null], ['-acme', null], ['a'.repeat(40), null], ['https://gitlab.com/acme', null], ['https://github.com/orgs', null],
  ])('%s is %s', (text, org) => expect(organizationOf(text)).toBe(org));
});

describe('searchRepositories', () => {
  const repository = (nameWithOwner: string, language: string | null = null, description: string | null = null): CatalogRepository => ({
    id: nameWithOwner, nameWithOwner, language, description, isArchived: false, isFork: false, pushedAt: null, cloneUrl: '',
  });
  const all = [
    repository('acme/web', 'TypeScript', 'Shows each payment'), repository('acme/payments-api', 'Java'), repository('acme/ledger', null, 'Books'), repository('acme/payments-web', 'Go'),
  ];
  it.each([
    ['PAY', ['acme/payments-api', 'acme/payments-web', 'acme/web']],
    ['ypescr', ['acme/web']],
    ['web pay', ['acme/payments-web', 'acme/web']],
    ['ook', ['acme/ledger']],
    ['acme', []],
    ['https://github.com/Acme/Ledger/issues/4', ['acme/ledger']],
    ['git@github.com:acme/web.git', ['acme/web']],
    ['https://github.com/other/web', []],
  ])('%s finds %j', (text, found) => expect(searchRepositories(all, text).map((entry) => entry.nameWithOwner)).toEqual(found));
});

it('openOrganizationPage changes the address and tells the app', () => {
  const told = vi.fn();
  window.addEventListener('popstate', told);
  openOrganizationPage('acme');
  expect(`${window.location.pathname}${window.location.search}`).toBe('/projects/browse?org=acme');
  openOrganizationPage();
  expect(`${window.location.pathname}${window.location.search}`).toBe('/projects/browse');
  expect(told).toHaveBeenCalledTimes(2);
  window.removeEventListener('popstate', told);
});

it('problemWords speaks without an organization or an account too', () => {
  expect(problemWords(new CatalogProblemError({ reason: 'no-access' }), null).text).toBe('GitHub does not show the organizations to this account.');
  expect(problemWords(new CatalogProblemError({ reason: 'limit' }), null).text).toBe('GitHub asked for a pause.');
  expect(problemWords(new Error('Failed to fetch'), 'acme')).toEqual({ text: 'Overdeck could not read the list.', detail: 'Failed to fetch' });
});

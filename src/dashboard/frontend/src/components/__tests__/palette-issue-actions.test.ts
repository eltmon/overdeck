/** PAN-6887: the New issue… palette command. */
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_PROJECTS_KEY } from '../../lib/deckKeys';
import { LAST_PROJECT_STORAGE_KEY } from '../../lib/lastProject';
import { NO_PROJECT_KEY } from '../CommandDeck/projectsData';
import { useStartIssueDialogStore } from '../Stage/HomePane/startIssueDialogStore';
import { issuePaletteActions } from '../palette-issue-actions';

afterEach(() => {
  localStorage.removeItem(LAST_PROJECT_STORAGE_KEY);
  useStartIssueDialogStore.getState().close();
});

function run(lastProject: string | null) {
  if (lastProject !== null) localStorage.setItem(LAST_PROJECT_STORAGE_KEY, lastProject);
  const [action, ...rest] = issuePaletteActions();
  expect(rest).toEqual([]);
  expect(action).toMatchObject({ id: 'new-issue', label: 'New issue…', group: 'Actions' });
  action!.onSelect();
  return useStartIssueDialogStore.getState();
}

describe('issuePaletteActions', () => {
  it('opens the dialog on the last real project, with the Project select', () => {
    expect(run('overdeck')).toMatchObject({ open: true, projectKey: 'overdeck', chooseProject: true });
  });

  it.each([null, NO_PROJECT_KEY, ALL_PROJECTS_KEY])('asks for a project when the last one is %s', (last) => {
    expect(run(last)).toMatchObject({ open: true, projectKey: undefined, chooseProject: true });
  });
});

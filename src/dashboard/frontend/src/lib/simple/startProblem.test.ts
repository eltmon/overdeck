import { describe, expect, it } from 'vitest';
import { startProblem } from './startProblem';
import { findBannedWords } from './strings';

describe('startProblem (PAN-7978)', () => {
  it.each([
    [null, 'Overdeck did not answer.', 'Check that it is running, then start again.'],
    ['Workspace /w has uncommitted changes. Choose an action', 'There are unsaved changes from earlier work.', "Commit or discard them in the issue's folder, then start again."],
    ['The stack is not healthy: db', "The task's containers did not come up.", 'Start again in a minute.'],
    ['The stack is not healthy: No containers. Automatic rebuild failed: all predefined address pools have been fully subnetted', 'Docker has no free network for this task.', 'Stop the containers of a task that no agent works on, then start again.'],
    ['Stack did not become healthy in 300 s', "The task's containers did not come up.", 'Start again in a minute.'],
    ['Notes is a folder without Git. Planning and conversations work here. Building needs a Git repository.', 'This project is a folder without Git.', 'Make the folder a Git repository with a first commit, then start again. You can plan the issue now.'],
    ['Workspace creation failed: git', 'Overdeck could not prepare the code.', "Start again. If it fails again, read the report on the issue's page."],
    ['Failed to create workspace for PAN-1', 'Overdeck could not prepare the code.', "Start again. If it fails again, read the report on the issue's page."],
    ['Codex authentication expired', 'The coding agent is not signed in.', 'Sign in under Settings, then start again.'],
    ['Please re-authenticate', 'The coding agent is not signed in.', 'Sign in under Settings, then start again.'],
    ['Overdeck restarted during the start.', 'Overdeck restarted during the start.', 'Start again.'],
    ['No workspace xBRIEF found for PAN-1', 'There is no plan yet.', 'Start again. Overdeck plans it first.'],
    ['', 'Something went wrong while starting.', 'Start again.'],
    ['stack trace\n  at start', 'Something went wrong while starting.', "Start again. If it fails again, read the report on the issue's page."],
    ['x'.repeat(201), 'Something went wrong while starting.', "Start again. If it fails again, read the report on the issue's page."],
  ])('%s', (raw, text, todo) => {
    expect(startProblem(raw)).toEqual({ text, todo });
    expect(findBannedWords(`${text} ${todo}`)).toEqual([]);
  });

  it('a short text that the table does not know is its own reason, with the next step of the server (PAN-8025)', () => {
    expect(startProblem('PAN-1 waits for PAN-2, which is still open.')).toEqual({
      text: 'PAN-1 waits for PAN-2, which is still open.', todo: "Start again. If it fails again, read the report on the issue's page.",
    });
    expect(startProblem('The role has no model.', 'Choose one under Settings.')).toEqual({ text: 'The role has no model.', todo: 'Choose one under Settings.' });
  });

  it('a text that the table knows keeps its own next step', () => {
    expect(startProblem('Codex authentication expired', 'Run codex login').todo).toBe('Sign in under Settings, then start again.');
  });

  it('takes the first match', () => {
    expect(startProblem('Workspace creation failed: Building needs a Git repository.').text).toBe('This project is a folder without Git.');
    expect(startProblem('Workspace creation failed: authentication').text).toBe('Overdeck could not prepare the code.');
  });
});

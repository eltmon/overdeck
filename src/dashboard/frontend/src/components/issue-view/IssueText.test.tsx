/** PAN-8026 (WI-5) — the text of the issue, and its fold on the Overview. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Issue } from '../../types';
import { FOLD_HEIGHT_PX, IssueText } from './IssueText';
import { useIssueRecord } from './useIssueRecord';

vi.mock('../chat/ChatMarkdown', () => ({ ChatMarkdown: ({ text }: { text: string }) => <p>{text}</p> }));
vi.mock('./useIssueRecord', () => ({ useIssueRecord: vi.fn() }));

let height: number;
let measure: () => void;
beforeEach(() => {
  height = 0;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { measure = () => act(callback); }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
  vi.mocked(useIssueRecord).mockReturnValue({ issue: { description: 'A long story.' } as Issue, status: 'ready' });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('folds only a text above the limit, and opens and closes it', () => {
  render(<IssueText issueId="PAN-1" fold />);
  height = FOLD_HEIGHT_PX;
  measure();
  expect(screen.queryByRole('button')).toBeNull();
  height = FOLD_HEIGHT_PX + 1;
  measure();
  expect(screen.getByTestId('issue-text')).toHaveAttribute('data-folded');
  fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
  expect(screen.getByTestId('issue-text')).not.toHaveAttribute('data-folded');
  fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
  expect(screen.getByTestId('issue-text')).toHaveAttribute('data-folded');
});

it.each([
  ['loading', 'Loading the description…'],
  ['ready', 'The issue has no description.'],
  ['unavailable', 'The description could not be loaded.'],
] as const)('says why there is no text (%s)', (status, note) => {
  vi.mocked(useIssueRecord).mockReturnValue({ issue: null, status });
  render(<IssueText issueId="PAN-1" fold />);
  expect(screen.getByText(note)).toBeInTheDocument();
});

/** PAN-8036: the merge train with the project and the search of its page, and a switch that was not saved. */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../DialogProvider', () => ({ useConfirm: () => vi.fn(async () => true) }));

import { MergeTrainSection } from './MergeTrainSection';
import { board, car, callsTo, project, renderWithClient } from './train/__tests__/fixtures';

const BOARD = board([project({ cars: [car()] }), project({ projectKey: 'myn', projectName: 'mind-your-now', cars: [car({ issueId: 'MIN-1' })] })]);
let answer: () => Promise<Response>;

function show(props: Parameters<typeof MergeTrainSection>[0] = {}) {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/merge-train/config') return init?.method === 'POST' ? answer() : Response.json({ merge_train_enabled: false });
    if (url.startsWith('/api/merge-train/board')) return Response.json(BOARD);
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchImpl);
  renderWithClient(<MergeTrainSection {...props} />);
  return fetchImpl;
}
const flip = async () => {
  const button = await screen.findByRole('switch', { name: 'Merge train' });
  await waitFor(() => expect(button).toHaveTextContent('Off'));
  fireEvent.click(button);
  return button;
};

afterEach(() => { vi.unstubAllGlobals(); });

describe('MergeTrainSection', () => {
  it('shows the project of the page only, and says that the search does not narrow it', async () => {
    show({ project: 'myn', query: 'login' });
    expect(await screen.findByTestId('merge-train-project-myn')).toBeInTheDocument();
    expect(screen.queryByTestId('merge-train-project-overdeck')).toBeNull();
    expect(screen.getByText('The search does not narrow the merge train.')).toBeInTheDocument();
  });

  it('says nothing about a search that is empty', async () => {
    show({ project: null, query: ' ' });
    expect(await screen.findByTestId('merge-train-project-overdeck')).toBeInTheDocument();
    expect(screen.getByTestId('merge-train-project-myn')).toBeInTheDocument();
    expect(screen.queryByText('The search does not narrow the merge train.')).toBeNull();
  });

  it.each<[string, () => Promise<Response>, string]>([
    ['the reason of the server', async () => Response.json({ error: 'config.yaml cannot be written' }, { status: 500 }), 'config.yaml cannot be written'],
    ['a server that does not answer', async () => { throw new TypeError('Failed to fetch'); }, 'Overdeck did not answer.'],
  ])('returns the switch and shows %s when it was not saved', async (_name, refuse, reason) => {
    answer = refuse;
    const fetchImpl = show();
    const button = await flip();
    expect(await screen.findByRole('alert')).toHaveTextContent(`The merge train was not changed: ${reason}`);
    expect(button).toHaveAttribute('aria-checked', 'false');
    expect(callsTo(fetchImpl, 'POST', '/api/merge-train/config')).toHaveLength(1);
  });

  it('shows no line after a switch that was saved', async () => {
    answer = async () => Response.json({ merge_train_enabled: true });
    show();
    const button = await flip();
    await waitFor(() => expect(button).toHaveTextContent('On'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

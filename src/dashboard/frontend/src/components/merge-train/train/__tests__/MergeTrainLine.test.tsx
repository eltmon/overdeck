/**
 * PAN-6397 FR-14: the one-line merge train on Project Home. Nothing for an
 * idle project; the waiting count inside `id="merge-train"`; Details shows
 * the project card; the switch posts the project override.
 */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MergeTrainLine, hasSomethingToMerge } from '../MergeTrainLine';
import { board, callsTo, car, errorResponse, gen, mockFetch, project, renderWithClient, strike } from './fixtures';

vi.mock('../../../DialogProvider', () => ({ useConfirm: () => vi.fn(async () => true) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const BOARD_URL = '/api/merge-train/board?project=overdeck';

describe('hasSomethingToMerge', () => {
  it('is false for an idle project and true for cars, strikes, a batch in play, an error or a notice', () => {
    expect(hasSomethingToMerge(project())).toBe(false);
    expect(hasSomethingToMerge(project({ batches: [gen({ status: 'promoted' })] }))).toBe(false);
    expect(hasSomethingToMerge(project({ cars: [car()] }))).toBe(true);
    expect(hasSomethingToMerge(project({ strikes: [strike()] }))).toBe(true);
    expect(hasSomethingToMerge(project({ batches: [gen({ status: 'assembling' })] }))).toBe(true);
    expect(hasSomethingToMerge(project({ error: 'could not read' }))).toBe(true);
  });
});

describe('MergeTrainLine', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders nothing for an idle project', async () => {
    const fetchImpl = mockFetch({ [BOARD_URL]: board([project()]) });
    const { container } = renderWithClient(<MergeTrainLine projectKey="overdeck" active />);
    await waitFor(() => expect(callsTo(fetchImpl, 'GET', BOARD_URL).length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector('[data-testid="merge-train-line"]')).toBeNull();
  });

  it('renders one line inside id="merge-train" with the waiting count for two cars', async () => {
    mockFetch({ [BOARD_URL]: board([project({ cars: [car(), car({ issueId: 'PAN-2' })] })]) });
    renderWithClient(<MergeTrainLine projectKey="overdeck" active />);
    const line = await screen.findByTestId('merge-train-line');
    expect(line.id).toBe('merge-train');
    expect(line).toHaveTextContent('Merge train on');
    expect(line).toHaveTextContent('· 2 waiting to merge');
    expect(screen.queryByTestId('merge-train-project-overdeck')).toBeNull();
  });

  it('says Merge train off when the project train is off', async () => {
    mockFetch({ [BOARD_URL]: board([project({ enabled: false, override: 'disabled', cars: [car()] })]) });
    renderWithClient(<MergeTrainLine projectKey="overdeck" active />);
    expect(await screen.findByTestId('merge-train-line')).toHaveTextContent('Merge train off');
  });

  it('Details shows the project card and Hide details hides it', async () => {
    mockFetch({ [BOARD_URL]: board([project({ cars: [car()] })]) });
    renderWithClient(<MergeTrainLine projectKey="overdeck" active />);
    fireEvent.click(await screen.findByTestId('merge-train-line-details'));
    expect(screen.getByTestId('merge-train-project-overdeck')).toBeInTheDocument();
    expect(screen.getAllByTestId('merge-train-switch-overdeck')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(screen.queryByTestId('merge-train-project-overdeck')).toBeNull();
  });

  it('says the merge train could not be loaded when the board read fails', async () => {
    mockFetch({ [BOARD_URL]: errorResponse(500, { error: 'boom' }) });
    renderWithClient(<MergeTrainLine projectKey="overdeck" active />);
    const line = await screen.findByTestId('merge-train-line');
    expect(line.id).toBe('merge-train');
    expect(line).toHaveTextContent('Could not load the merge train.');
  });

  it('the switch posts to /api/projects/<key>/merge-train', async () => {
    const fetchImpl = mockFetch({
      [BOARD_URL]: board([project({ cars: [car()] })]),
      'POST /api/projects/overdeck/merge-train': { value: 'disabled', effective: false },
    });
    renderWithClient(<MergeTrainLine projectKey="overdeck" active />);
    fireEvent.click(await screen.findByTestId('merge-train-switch-overdeck'));
    await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/api/projects/overdeck/merge-train')).toHaveLength(1));
    const [, init] = callsTo(fetchImpl, 'POST', '/api/projects/overdeck/merge-train')[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ value: 'disabled' });
  });
});

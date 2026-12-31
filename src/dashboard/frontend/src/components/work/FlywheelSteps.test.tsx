import type { FlywheelDerivedStatus } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boardStatus } from '../flywheel/__tests__/fixtures';
import { FlywheelSteps } from './FlywheelSteps';

const PROJECTS = [{ key: 'overdeck', name: 'Overdeck', path: '/repos/overdeck' }, { key: 'myn', name: 'Mind Your Now', path: '/repos/myn' }];
let status: FlywheelDerivedStatus | null;
let projects: () => Response;
const statusReads = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === '/api/flywheel/status').length;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function show(props: Partial<Parameters<typeof FlywheelSteps>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const steps = (more: typeof props) => <QueryClientProvider client={client}><FlywheelSteps layout="board" project={null} query="" {...props} {...more} /></QueryClientProvider>;
  const view = render(steps({}));
  await pass(100);
  return { change: (more: typeof props) => view.rerender(steps(more)) };
}
/** The cards in each step, as "step: card card". */
const cards = () => screen.getAllByRole('region').map((step) => {
  const ids = within(step).queryAllByTestId(/^flywheel-(card|shipped-card)-/).map((card) => card.dataset.testid!.replace(/^flywheel-(shipped-)?card-/, ''));
  return `${step.dataset.testid!.replace('flywheel-lane-', '')}: ${ids.join(' ')}`.trim();
}).filter((line) => !line.endsWith(':'));

beforeEach(() => {
  vi.useFakeTimers();
  status = boardStatus();
  projects = () => Response.json(PROJECTS);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/flywheel/status') return status ? Response.json(status) : new Response(null, { status: 503 });
    if (String(input) === '/api/registered-projects') return projects();
    return Response.json({});
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('"Flywheel" in Work (PAN-8035)', () => {
  it.each(['board', 'list'] as const)('shows every card of the status in its step as %s, also without an issue in the store', async (layout) => {
    const onOpenIssue = vi.fn();
    await show({ layout, onOpenIssue });
    expect(cards()).toEqual(['plan: PAN-5290', 'build: PAN-5276 PAN-5095', 'checks: PAN-5275', 'review: PAN-5278', 'merge: PAN-5281', 'deploy: aaaaaaaa', 'done: cccccccc']);
    fireEvent.click(screen.getByTestId('flywheel-card-PAN-5278'));
    expect(onOpenIssue).toHaveBeenCalledWith('PAN-5278');
  });

  it.each([
    ['pan-5276', ['build: PAN-5276']], ['CONVOYS', ['review: PAN-5278']], ['pr #5290', ['review: PAN-5278']], ['PR #5273', ['deploy: aaaaaaaa']], ['batch heads', ['done: cccccccc']],
  ])('searches for "%s" in the number, the title and the pull request', async (query, expected) => {
    await show({ query });
    expect(cards()).toEqual(expected);
  });

  it('says that nothing matches the search', async () => {
    await show({ query: ' x9 ' });
    expect(screen.getByRole('status')).toHaveTextContent('No step of the Flywheel matches “x9”.');
  });

  it('shows the cards with its own project, and names it with another one', async () => {
    const { change } = await show({ project: 'overdeck' });
    expect(cards()).toHaveLength(7);
    change({ project: 'myn' });
    expect(screen.getByRole('status')).toHaveTextContent('The Flywheel works on Overdeck. It has no issue of Mind Your Now.');
    expect(screen.queryByTestId('flywheel-lane-board')).toBeNull();
  });

  it('hides no card while nobody knows the projects', async () => {
    projects = () => new Response(null, { status: 500 });
    await show({ project: 'myn' });
    expect(cards()).toHaveLength(7);
  });

  it('after a failure asks again in 30 seconds, not in 5, and keeps the last cards', async () => {
    await show();
    expect(statusReads()).toBe(1);
    status = null;
    await pass(5_000);
    expect(statusReads()).toBe(2);
    expect(screen.getByRole('status')).toHaveTextContent('Overdeck could not read the Flywheel. It asks again in 30 seconds.');
    expect(cards()).toHaveLength(7);
    await pass(29_000);
    expect(statusReads()).toBe(2);
    status = boardStatus({ inFlight: [] });
    await pass(1_500);
    expect(statusReads()).toBe(3);
    expect(screen.queryByRole('status')).toBeNull();
    expect(cards()).toEqual(['deploy: aaaaaaaa', 'done: cccccccc']);
  });

  it('says that the first read failed, also after a change of the layout', async () => {
    status = null;
    const { change } = await show();
    change({ layout: 'list' });
    await pass(1_000);
    expect(screen.getByRole('status')).toHaveTextContent('Overdeck could not read the Flywheel. It asks again in 30 seconds.');
    expect(statusReads()).toBe(1);
  });
});

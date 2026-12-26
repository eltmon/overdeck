/**
 * PAN-4753 WI-10 (FR-19): one project's card. Mode chip, the Train switch
 * posting the project override, the train-off banners, the hero batch and
 * queue heading by mode, D4's window line, and live-batch members rendered
 * as batch chips rather than queue rows.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectTrainCard, pickHeroBatch } from '../ProjectTrainCard';
import type { BoardProject } from '../boardTypes';
import { callsTo, car, gen, member, mockFetch, project, renderWithClient, reportedChain } from './fixtures';

vi.mock('../../../DialogProvider', () => ({ useConfirm: () => vi.fn(async () => true) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

function renderCard(p: BoardProject, masterEnabled = true) {
  return renderWithClient(<ProjectTrainCard project={p} masterEnabled={masterEnabled} />);
}

const HOLD = project({
  projectKey: 'myn',
  projectName: 'mind-your-now',
  repo: 'eltmon/mind-your-now',
  forge: 'gitlab',
  polyrepo: ['frontend', 'api'],
  mode: 'hold',
  batches: [gen(), gen({ name: 'uat/min-otter-1101-3', status: 'superseded', statusReason: 'replaced by uat/min-otter-1101-4' })],
  cars: [
    car({ issueId: 'MIN-1102', state: 'held', route: 'batch', liveBatch: 'uat/min-otter-1101-4' }),
    car({ issueId: 'MIN-1107', title: 'Calendar: two-way sync', state: 'failed', route: 'batch' }),
  ],
});

describe('ProjectTrainCard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('the project name opens the project when onOpenProject is given', () => {
    mockFetch({});
    const onOpenProject = vi.fn();
    renderWithClient(<ProjectTrainCard project={HOLD} masterEnabled onOpenProject={onOpenProject} />);
    const nameButton = screen.getByTestId('merge-train-project-name-myn');
    expect(nameButton.tagName).toBe('BUTTON');
    expect(nameButton.className).toContain('cursor-pointer');
    expect(nameButton.className).toContain('hover:underline');
    expect(nameButton.closest('h3')?.className).toContain('text-[16px] font-medium text-foreground');
    fireEvent.click(nameButton);
    expect(onOpenProject).toHaveBeenCalledTimes(1);
    expect(onOpenProject).toHaveBeenCalledWith('mind-your-now');
  });

  it('renders a plain project name with no onOpenProject', () => {
    mockFetch({});
    renderCard(HOLD);
    const heading = screen.getByTestId('merge-train-project-myn').querySelector('h3');
    expect(heading?.textContent).toBe('mind-your-now');
    expect(heading?.className).toContain('text-[16px] font-medium text-foreground');
    expect(screen.queryByTestId('merge-train-project-name-myn')).toBeNull();
  });

  it('shows the mode chip and repo line', () => {
    mockFetch({});
    renderCard(project());
    expect(screen.getByTestId('mode-chip-overdeck').textContent).toBe('Auto-merge');
    expect(screen.getByTestId('merge-train-project-overdeck').textContent).toContain('eltmon/overdeck · github');
    mockFetch({});
    renderCard(HOLD);
    expect(screen.getByTestId('mode-chip-myn').textContent).toBe('Holds for UAT');
  });

  it('shows Merges by hand with the reason as the title for a manual-merge auto project (PAN-5965)', () => {
    mockFetch({});
    renderCard(project({ manualMerge: 'gitlab', forge: 'gitlab', projectKey: 'gl-only' }));
    const chip = screen.getByTestId('mode-chip-gl-only');
    expect(chip.textContent).toBe('Merges by hand');
    expect(chip.getAttribute('title')).toBe('Overdeck does not merge GitLab merge requests automatically.');
  });

  it('shows Merges by hand, naming the opt-in, for a polyrepo project that has not opted in (PAN-6070 review)', () => {
    mockFetch({});
    renderCard(project({ manualMerge: 'polyrepo', polyrepo: ['frontend', 'api'], projectKey: 'myn-off' }));
    const chip = screen.getByTestId('mode-chip-myn-off');
    expect(chip.textContent).toBe('Merges by hand');
    expect(chip.getAttribute('title')).toContain('auto_merge_polyrepo: true');
  });

  it('shows Auto-merge for a polyrepo auto project that opted in (PAN-6070)', () => {
    mockFetch({});
    renderCard(project({ manualMerge: null, polyrepo: ['frontend', 'api'], projectKey: 'myn-poly' }));
    expect(screen.getByTestId('mode-chip-myn-poly').textContent).toBe('Auto-merge');
  });

  it('the Train switch posts the project override', async () => {
    const fetchImpl = mockFetch({ 'POST /api/projects/overdeck/merge-train': { value: 'disabled', effective: false } });
    const { client } = renderCard(project());
    fireEvent.click(screen.getByTestId('merge-train-switch-overdeck'));
    await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/api/projects/overdeck/merge-train')).toHaveLength(1));
    const [, init] = callsTo(fetchImpl, 'POST', '/api/projects/overdeck/merge-train')[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ value: 'disabled' });
    await waitFor(() => expect(client.getQueryData(['project-merge-train', 'overdeck'])).toEqual({ value: 'disabled', effective: false }));
  });

  it('turning the switch back on clears the override', async () => {
    const fetchImpl = mockFetch({ 'POST /api/projects/overdeck/merge-train': { value: null, effective: true } });
    renderCard(project({ enabled: false, override: 'disabled' }));
    fireEvent.click(screen.getByTestId('merge-train-switch-overdeck'));
    await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/api/projects/overdeck/merge-train')).toHaveLength(1));
    const [, init] = callsTo(fetchImpl, 'POST', '/api/projects/overdeck/merge-train')[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ value: null });
  });

  it('shows the train-off banner, and the master banner when every project is off', () => {
    mockFetch({});
    const { unmount } = renderCard(project({ enabled: false, override: 'disabled' }));
    expect(screen.getByTestId('train-off-banner-overdeck').textContent).toContain('Train off.');
    unmount();
    renderCard(project({ enabled: false }), false);
    expect(screen.getByTestId('train-off-banner-overdeck').textContent).toContain('Merge train is off for all projects.');
  });

  it('a manual-merge project\'s train-off banner says nothing merges on its own, not after the cooldown (PAN-5965)', () => {
    mockFetch({});
    renderCard(project({ enabled: false, manualMerge: 'gitlab' }));
    const banner = screen.getByTestId('train-off-banner-overdeck').textContent ?? '';
    expect(banner).toContain('nothing merges on its own');
    expect(banner).not.toContain('merges on its own after the cooldown');
  });

  it('a manual-merge project\'s intro line never says it merges on its own (PAN-5965)', () => {
    mockFetch({});
    renderCard(project({ manualMerge: 'gitlab' }));
    expect(screen.getByTestId('merge-train-project-overdeck').textContent).not.toContain('merges on its own 5 minutes');
  });

  it('the Train switch "on" title names the manual-merge exception, and keeps today\'s title otherwise (PAN-5965)', () => {
    mockFetch({});
    const { unmount } = renderCard(project({ manualMerge: 'gitlab' }));
    expect(screen.getByTestId('merge-train-switch-overdeck').getAttribute('title')).toBe(
      'The merge train is on for this project. Turning it off stops batches; nothing here merges on its own either way.',
    );
    unmount();
    renderCard(project());
    expect(screen.getByTestId('merge-train-switch-overdeck').getAttribute('title')).toBe(
      'The merge train is on for this project. Turn it off to merge each ready PR on its own.',
    );
  });

  it('a hold project shows the hero batch, the older batch row and "Not in a batch yet"', () => {
    mockFetch({});
    renderCard(HOLD);
    expect(screen.getByTestId('hero-batch-myn').textContent).toContain('min-otter-1101-4');
    expect(screen.getByTestId('older-batch-min-otter-1101-3').textContent).toContain('superseded');
    expect(screen.getByTestId('train-queue-myn').textContent).toContain('Not in a batch yet (1)');
    expect(screen.getByTestId('merge-train-project-myn').textContent).toContain('Each feature spans frontend + api.');
  });

  it('a live-batch member renders as a batch chip, not a queue row', () => {
    mockFetch({});
    renderCard(HOLD);
    expect(screen.queryByTestId('train-car-MIN-1102')).toBeNull();
    expect(screen.getByTestId('batch-member-MIN-1102')).toBeTruthy();
    expect(screen.getByTestId('train-car-MIN-1107')).toBeTruthy();
  });

  it('an auto project with no batches shows no batch section and "Waiting to merge"', () => {
    mockFetch({});
    renderCard(project({ cars: [car(), car({ issueId: 'PAN-2', state: 'cooldown', mergeAt: new Date(Date.now() + 60_000).toISOString() })] }));
    expect(screen.queryByTestId('hero-batch-overdeck')).toBeNull();
    expect(screen.getByTestId('train-queue-overdeck').textContent).toContain('Waiting to merge (2)');
    expect(screen.getByTestId('merge-train-project-overdeck').textContent).toContain('Each approved feature merges on its own once its checks are green, at the earliest 5 minutes after the approval.');
  });

  it('D4: an auto project with a window batch renders it, with the window intro', () => {
    mockFetch({});
    renderCard(project({
      window: { size: 3, waitMinutes: 30, waiting: 0, nextBatchAt: null },
      batches: [gen({ name: 'uat/pan-train-1114-1', status: 'ready' })],
    }));
    expect(screen.getByTestId('hero-batch-overdeck').textContent).toContain('pan-train-1114-1');
    expect(screen.getByTestId('merge-train-project-overdeck').textContent).toContain('Ready features merge together in batches of 3, or after 30 minutes.');
  });

  describe('next batch line', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-14T12:00:00.000Z'));
    });

    it('counts down to the next batch and says now when it is due', () => {
      mockFetch({});
      renderCard(project({
        window: { size: 3, waitMinutes: 30, waiting: 2, nextBatchAt: '2026-11-14T12:12:00.000Z' },
        cars: [car({ state: 'held', route: 'batch' }), car({ issueId: 'PAN-2', state: 'held', route: 'batch' })],
      }));
      expect(screen.getByTestId('next-batch-overdeck').textContent).toBe('Next batch in 12 min: 2 of 3 waiting');
      act(() => { vi.advanceTimersByTime(12 * 60_000); });
      expect(screen.getByTestId('next-batch-overdeck').textContent).toBe('Next batch now: 2 of 3 waiting');
    });
  });

  it('a failed project read renders one muted line', () => {
    mockFetch({});
    renderCard(project({ error: 'gh pr list failed: rate limited' }));
    expect(screen.getByTestId('merge-train-error-overdeck').textContent).toBe('gh pr list failed: rate limited');
    expect(screen.queryByTestId('train-queue-overdeck')).toBeNull();
  });
});

describe('pickHeroBatch', () => {
  it('prefers the newest assembling/ready batch, then superseded', () => {
    const a = gen({ name: 'uat/a', status: 'invalidated' });
    const b = gen({ name: 'uat/b', status: 'superseded' });
    const c = gen({ name: 'uat/c', status: 'ready' });
    expect(pickHeroBatch([a, b, c])?.name).toBe('uat/c');
    expect(pickHeroBatch([a, b])?.name).toBe('uat/b');
    expect(pickHeroBatch([a])).toBeNull();
  });
});

describe('ProjectTrainCard outcome hero (PAN-5364)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('after a merge the merged batch is the top entry and the voided rebuild folds under it', () => {
    mockFetch({});
    renderCard(project({ batches: reportedChain() }));
    const heroSlot = screen.getByTestId('hero-batch-overdeck');
    expect(heroSlot.getAttribute('data-outcome')).toBe('true');
    expect(heroSlot.textContent).toContain('pan-train-moss-1115-11');
    expect(heroSlot.textContent).toContain('merged to main · 8ed9e9e');
    expect(screen.getByTestId('outcome-folded-overdeck').textContent)
      .toContain('2 rebuilds voided when this merged: pan-train-moss-1115-12, pan-train-moss-1115-10');
    expect(screen.queryByTestId('older-batch-pan-train-moss-1115-12')).toBeNull();

    fireEvent.click(within(screen.getByTestId('outcome-folded-overdeck')).getByRole('button', { name: 'show' }));
    expect(screen.getByTestId('older-batch-pan-train-moss-1115-12')).toBeTruthy();
    expect(screen.getByTestId('older-batch-pan-train-moss-1115-10')).toBeTruthy();
  });

  it('a promoted batch with a newer failed batch shows no outcome and offers Retry batch assembly', () => {
    mockFetch({});
    const merged = reportedChain()[1]!;
    const failed = gen({ name: 'uat/pan-train-moss-1115-13', status: 'failed', createdAt: '2026-11-15T15:20:00.000Z', updatedAt: '2026-11-15T15:21:00.000Z' });
    const { container } = renderCard(project({
      batches: [failed, merged],
      cars: [car({ issueId: 'PAN-1', state: 'held', route: 'batch' }), car({ issueId: 'PAN-2', state: 'held', route: 'batch' })],
    }));
    expect(screen.getByTestId('merge-train-retry-assembly-overdeck')).toBeTruthy();
    expect(container.querySelector('[data-outcome]')).toBeNull();
  });
});

describe('ProjectTrainCard older list grouping (PAN-5364)', () => {
  afterEach(() => vi.unstubAllGlobals());

  const hero = gen({ name: 'uat/pan-live-1115-20', status: 'ready', members: [member('PAN-9')] });
  const olderRowCount = () => screen.queryAllByTestId(/^older-batch-(?!run-)/).length;

  it('a run of identical voided rebuilds renders as one row', () => {
    mockFetch({});
    const voided = Array.from({ length: 8 }, (_, i) => gen({
      name: `uat/pan-void-1115-${8 - i}`, status: 'invalidated', members: [member('PAN-1'), member('PAN-2', 2)],
    }));
    renderCard(project({ batches: [hero, ...voided] }));
    const runs = screen.getAllByTestId(/^older-batch-run-/);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.textContent).toContain('8 rebuilds voided');
    for (const g of voided) expect(screen.queryByTestId(`older-batch-${g.name.replace('uat/', '')}`)).toBeNull();
  });

  it('the older list shows three rows and a show-more button', () => {
    mockFetch({});
    const voided = [1, 2, 3, 4, 5].map((n) => gen({ name: `uat/pan-void-1115-${n}`, status: 'invalidated', members: [member(`PAN-${n}`)] }));
    renderCard(project({ batches: [hero, ...voided] }));
    expect(olderRowCount()).toBe(3);
    const more = screen.getByTestId('older-more-overdeck');
    expect(more.textContent).toBe('show 2 more');
    fireEvent.click(more);
    expect(olderRowCount()).toBe(5);
    expect(screen.getByTestId('older-more-overdeck').textContent).toBe('show fewer');
  });

  it('covered voided batches sit behind a toggle', () => {
    mockFetch({});
    renderCard(project({ batches: reportedChain() }));
    const covered = screen.getByTestId('covered-voided-overdeck');
    expect(covered.textContent).toContain('7 voided batches whose features all merged later');
    expect(screen.queryByTestId('older-batch-pan-train-moss-1115-3')).toBeNull();
    expect(screen.queryByTestId(/^older-batch-run-/)).toBeNull();

    fireEvent.click(within(covered).getByRole('button', { name: 'show' }));
    const run = screen.getByTestId('older-batch-run-pan-train-moss-1115-9');
    fireEvent.click(within(run).getByRole('button', { name: 'show' }));
    expect(screen.getByTestId('older-batch-pan-train-moss-1115-3')).toBeTruthy();
  });
});

/** Ported from the retired view's PAN-4598 retry-assembly tests (review of #5300). */
describe('ProjectTrainCard retry batch assembly', () => {
  afterEach(() => vi.unstubAllGlobals());

  const FAILED = gen({ name: 'uat/pan-onyx-0920-6', status: 'failed' });
  const twoHeld = [
    car({ issueId: 'PAN-1', state: 'held', route: 'batch' }),
    car({ issueId: 'PAN-2', state: 'held', route: 'batch' }),
  ];

  it('offers Retry batch assembly when the newest batch failed and none is testable, and POSTs a forced assemble', async () => {
    const fetchImpl = mockFetch({ 'POST /api/merge-train/assemble': { projects: [{ projectKey: 'overdeck', result: { action: 'assembled' } }] } });
    renderCard(project({ batches: [FAILED], cars: twoHeld }));
    fireEvent.click(screen.getByTestId('merge-train-retry-assembly-overdeck'));
    await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/api/merge-train/assemble')).toHaveLength(1));
    const [, init] = callsTo(fetchImpl, 'POST', '/api/merge-train/assemble')[0]!;
    expect(JSON.parse(String(init!.body))).toEqual({ project: 'overdeck' });
  });

  it('a newer non-failed batch means the failure is history: no retry', () => {
    mockFetch({});
    renderCard(project({ batches: [gen({ name: 'uat/pan-onyx-1024', status: 'invalidated' }), FAILED], cars: twoHeld }));
    expect(screen.queryByTestId('merge-train-retry-assembly-overdeck')).toBeNull();
  });

  it('one unheld feature merges on its own: no retry that could not build a batch', () => {
    mockFetch({});
    renderCard(project({ batches: [FAILED], cars: [car({ issueId: 'PAN-1', state: 'ready', route: 'auto-merge' })] }));
    expect(screen.queryByTestId('merge-train-retry-assembly-overdeck')).toBeNull();
  });

  it('with the train off: no retry and no Merge buttons, since merge-next refuses', () => {
    mockFetch({});
    renderCard(project({ enabled: false, batches: [FAILED], cars: twoHeld }));
    expect(screen.queryByTestId('merge-train-retry-assembly-overdeck')).toBeNull();
    expect(screen.queryByTestId('car-merge-PAN-1')).toBeNull();
  });

  it('the train-off banner says held features wait in a hold project', () => {
    mockFetch({});
    renderCard(project({ mode: 'hold', enabled: false }));
    expect(screen.getByTestId('train-off-banner-overdeck').textContent).toContain('features held for UAT wait until the train is on again');
  });
});

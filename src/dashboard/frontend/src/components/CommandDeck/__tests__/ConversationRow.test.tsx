import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { publishUsageLimitHold } from '../../../lib/useUsageLimitHoldEntry';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConversationRow } from '../ConversationRow';
import type { Conversation } from '../ConversationList';
import type { ConversationMutations } from '../useConversationMutations';
import { useContinueOnDeviceStore } from '../../chat/continueOnDevice/continueOnDeviceStore';
import { useScheduleDialogStore } from '../../chat/ConversationScheduleDialog';
import { formatLocalWhen } from '../conversation-triage';
import styles from '../styles/command-deck.module.css';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// PAN-4562: a fake runtime definition reaches the row label with no row code change.
// Real harness names pass through to the real lookups.
vi.mock('@overdeck/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@overdeck/contracts')>();
  const fake = { ...actual.MUSE_BEHAVIOR, displayName: 'Fake Harness' };
  const isFake = (harness: unknown) => harness === 'fake-harness';
  return {
    ...actual,
    normalizeHarnessName: (harness: unknown) => (isFake(harness) ? 'fake-harness' : actual.normalizeHarnessName(harness)),
    getRuntimeBehavior: (harness: never) => (isFake(harness) ? fake : actual.getRuntimeBehavior(harness)),
  };
});

vi.mock('../../DialogProvider', () => ({
  useConfirm: () => vi.fn().mockResolvedValue(true),
}));

const conversation: Conversation = {
  id: 1,
  name: 'test-conversation',
  tmuxSession: 'conv-test-conversation',
  status: 'ended',
  cwd: '/tmp',
  issueId: null,
  createdAt: '2026-08-01T00:00:00.000Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: false,
  title: 'Test conversation',
};

const mutations: ConversationMutations = {
  detach: vi.fn(),
  isDetachPending: vi.fn(() => false),
  archive: vi.fn(),
  isArchivePending: vi.fn(() => false),
  stop: vi.fn(),
  isStopPending: vi.fn(() => false),
  rename: vi.fn(),
  retitle: vi.fn(),
  isRetitlePending: vi.fn(() => false),
  toggleFavorite: vi.fn(),
  move: vi.fn(),
  linkPullRequest: vi.fn(),
  unlinkPullRequest: vi.fn(),
  triage: vi.fn(),
  undoLastTriage: vi.fn(() => false),
  openForkModal: vi.fn(),
  submitFork: vi.fn(),
  forkTarget: null,
  forkTargetMode: undefined,
  forkTargetFocus: undefined,
  closeForkModal: vi.fn(),
  isForkPending: false,
};

function renderRow(overrides: Partial<Conversation>, rowProps: Partial<React.ComponentProps<typeof ConversationRow>> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ConversationRow
        conv={{ ...conversation, ...overrides }}
        isSelected={false}
        onSelect={vi.fn()}
        mutations={mutations}
        {...rowProps}
      />
    </QueryClientProvider>,
  );
}

describe('ConversationRow model metadata', () => {
  // PAN-6564: every row names its harness and model on the provider tag, at
  // the right end of the title line; the meta line's tooltip keeps branch and
  // tokens only.
  it('shows the provider tag on a claude-code row, with no harness word on the meta line', () => {
    renderRow({ harness: 'claude-code', model: 'claude-opus-5-5' });

    const tag = screen.getByTestId('conversation-provider-tag');
    expect(tag).toHaveTextContent('Opus 5.5');
    expect(tag).toHaveAttribute('title', 'Harness Claude Code · Model Opus 5.5 (claude-opus-5-5)');
    expect(screen.getByTestId('conversation-meta-line')).not.toHaveTextContent('Claude Code');
  });

  it('carries the branch and tokens, but not the model or harness, in the meta line tooltip', () => {
    renderRow({ harness: 'claude-code', model: 'k3', branch: 'feature/pan-1', totalTokens: 1200 });

    const title = screen.getByTestId('conversation-meta-line').getAttribute('title') ?? '';
    expect(title).toBe('Branch feature/pan-1 · 1.2k tokens');
    expect(screen.getByTestId('conversation-provider-tag')).toHaveTextContent('Kimi K3');
  });

  // PAN-6564: line 2 is four fixed slots; an empty slot keeps its place.
  it('renders exactly four meta slots in order, even when diff and cost are empty', () => {
    renderRow({});
    const slots = [...screen.getByTestId('conversation-meta-line').children].map((el) => el.getAttribute('data-meta-slot'));
    expect(slots).toEqual(['activity', 'diff', 'cost', 'tail']);
    expect(screen.getByTestId('conversation-meta-line').querySelector('[data-meta-slot="diff"]')).toBeEmptyDOMElement();
    expect(screen.getByTestId('conversation-meta-line').querySelector('[data-meta-slot="cost"]')).toBeEmptyDOMElement();
  });

  it('fills every slot for a row with changes, cost and a pull request, with the PR first in the tail', () => {
    renderRow({
      changeTotals: { files: 2, additions: 51, deletions: 5, uncommittedFiles: 1, commitsLocal: 0 },
      totalCost: 26.73,
      pullRequest: {
        host: 'github.com',
        repository: 'o/r',
        number: 719,
        url: 'https://github.com/o/r/pull/719',
        source: 'branch',
        linkedAt: '2026-08-01T00:00:00.000Z',
        dismissedAt: null,
      },
      nextScheduledRunAt: '2099-01-01T15:00:00.000Z',
      scheduleCount: 1,
    } as Partial<Conversation>);
    const line = screen.getByTestId('conversation-meta-line');
    expect([...line.children].map((el) => el.getAttribute('data-meta-slot'))).toEqual(['activity', 'diff', 'cost', 'tail']);
    expect(line.querySelector('[data-meta-slot="diff"]')).toHaveTextContent('+51 −5');
    expect(line.querySelector('[data-meta-slot="diff"]')).toHaveAttribute('title', '2 files changed · 1 not committed');
    expect(line.querySelector('[data-meta-slot="cost"]')).toHaveTextContent('$26.73');
    const tail = line.querySelector('[data-meta-slot="tail"]')!;
    expect(tail.firstElementChild).toHaveTextContent('#719');
    expect(within(tail as HTMLElement).getByTestId('schedule-badge')).toBeInTheDocument();
    expect(line.textContent).not.toMatch(/no file\s+changes/);
  });

  it('keeps the fork and stall badges inside the tail', () => {
    renderRow({ sessionAlive: true, stalledSince: '2026-09-20T14:23:08.000Z', spawnError: 'harness not found' });
    const tail = screen.getByTestId('conversation-meta-line').querySelector('[data-meta-slot="tail"]') as HTMLElement;
    expect(within(tail).getByText(/waiting on agent — no activity since/i)).toBeInTheDocument();
    expect(within(tail).getByTitle('harness not found')).toBeInTheDocument();
  });

});

describe('ConversationRow drag and Move (PAN-5293 F-D20)', () => {
  it('is not a drag source', () => {
    renderRow({});
    const row = screen.getByText('Test conversation').closest('button');
    expect(row).not.toHaveAttribute('draggable');
  });

  it('lists registered projects under Move and moves to the chosen one', () => {
    const registeredProjects = [
      { key: 'alpha', name: 'Alpha', path: '/p/alpha' },
      { key: 'beta', name: 'Beta', path: '/p/beta' },
    ];
    renderRow({ cwd: '/p/alpha/src' }, { registeredProjects });
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move' }));
    const submenu = screen.getByRole('menu', { name: 'Move conversation' });
    expect(within(submenu).getByRole('menuitem', { name: 'Alpha' })).toBeDisabled();
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Beta' }));
    expect(mutations.move).toHaveBeenCalledWith({ name: 'test-conversation', projectKey: 'beta', projectName: 'Beta' });
  });
});

describe('ConversationRow provider tag (PAN-6564)', () => {
  it.each([
    ['claude-code', 'claude-opus-5-5', 'Claude Code', 'Opus 5.5'],
    ['codex', 'gpt-5.5', 'Codex', 'GPT-5.5'],
    ['pi', 'gemini-3.5-flash-lite', 'Pi', 'Gemini 3.5 Flash Lite'],
    ['muse', 'k3', 'Muse Code', 'Kimi K3'],
    ['ohmypi', 'glm-5.2', 'Oh My Pi', 'GLM 5.2'],
  ] as const)('%s + %s renders one tag naming %s and %s', (harness, model, harnessLabel, modelLabel) => {
    renderRow({ harness, model });
    const tags = screen.getAllByTestId('conversation-provider-tag');
    expect(tags).toHaveLength(1);
    expect(tags[0]).toHaveTextContent(modelLabel);
    expect(tags[0]).toHaveAttribute('title', `Harness ${harnessLabel} · Model ${modelLabel} (${model})`);
    expect(screen.getByTestId('conversation-meta-line')).not.toHaveTextContent(harnessLabel);
  });

  it('draws the harness glyph with no inline colour', () => {
    renderRow({ harness: 'codex', model: 'gpt-5.5' });
    const glyph = screen.getByTestId('conversation-provider-glyph');
    expect(glyph.getAttribute('style') ?? '').not.toMatch(/color/);
    expect(glyph).toHaveAttribute('aria-hidden', 'true');
  });

  it('renders a fake runtime definition by its declared displayName', () => {
    renderRow({ harness: 'fake-harness' as Conversation['harness'], model: 'gpt-5.5' });
    expect(screen.getByTestId('conversation-provider-tag').getAttribute('title')).toContain('Harness Fake Harness');
  });

  it('renders an unknown harness id raw, with the fallback glyph', () => {
    renderRow({ harness: 'future-harness' as Conversation['harness'], model: 'gpt-5.5' });
    const tag = screen.getByTestId('conversation-provider-tag');
    expect(tag.getAttribute('title')).toContain('Harness future-harness');
    expect(screen.getByTestId('conversation-provider-glyph')).toHaveClass('lucide-cpu');
  });

  it('shows a dash when no model is recorded', () => {
    renderRow({ harness: 'codex', model: null });
    const tag = screen.getByTestId('conversation-provider-tag');
    expect(tag).toHaveTextContent('—');
    expect(tag.getAttribute('title')).toContain('Model not recorded');
  });

  it('treats a missing harness as Claude Code', () => {
    renderRow({ harness: null as unknown as Conversation['harness'], model: 'claude-opus-5-5' });
    expect(screen.getByTestId('conversation-provider-tag')).toHaveAttribute('title', 'Harness Claude Code · Model Opus 5.5 (claude-opus-5-5)');
  });

  it('caps the model label tighter on a row that shows the project mark', () => {
    renderRow({ harness: 'codex', model: 'gpt-5.6-sol' }, { markProjectKey: 'overdeck' });
    const label = screen.getByTestId('conversation-provider-tag').lastElementChild;
    expect(label).toHaveClass(styles.conversationProviderModelTight);
    expect(styles.conversationProviderModelTight).toBeTruthy();
  });

  it('renders the tag on a nested row too', () => {
    renderRow({ harness: 'codex', model: 'gpt-5.5' }, { variant: 'nested' });
    expect(screen.getAllByTestId('conversation-provider-tag')).toHaveLength(1);
  });
});

describe('ConversationRow stalled OpenCode turn', () => {
  it('shows a muted stalled label instead of the working spinner', () => {
    renderRow({
      harness: 'opencode',
      sessionAlive: true,
      isWorking: true,
      currentTool: 'Bash',
      stalledSince: '2026-09-20T14:23:08.000Z',
    });

    expect(screen.getByText(/waiting on agent — no activity since/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Agent stalled in test-conversation')).toBeInTheDocument();
    expect(screen.queryByLabelText('Agent working in test-conversation')).not.toBeInTheDocument();
  });
});

describe('ConversationRow handoff-fallback badge (PAN-3736)', () => {
  it('shouts in red while the conversation has shown no sign of life', () => {
    renderRow({
      forkFallbackReason: 'handoff-request-failed',
      status: 'active',
      sessionAlive: false,
      lastActivityAt: null,
    });

    const badge = screen.getByText('Fallback: handoff-request-failed');
    // CSS-module class names are hashed at build time, so match the stem.
    expect(badge.parentElement?.className).toContain('conversationForkFailed');
    expect(screen.queryByText(/^Seeded via fallback:/)).not.toBeInTheDocument();
  });

  it('downgrades to a muted note once the conversation is demonstrably alive', () => {
    renderRow({
      forkFallbackReason: 'handoff-request-failed',
      status: 'active',
      sessionAlive: true,
    });

    const note = screen.getByText('Seeded via fallback: handoff-request-failed');
    expect(note.parentElement?.className).toContain('conversationForkFallbackNote');
    expect(note.parentElement?.className).not.toContain('conversationForkFailed');
    expect(screen.queryByText(/^Fallback:/)).not.toBeInTheDocument();
  });

  it('keeps the fork-status badges in charge while the fork is unresolved', () => {
    renderRow({
      forkFallbackReason: 'handoff-request-failed',
      forkStatus: 'spawning',
      status: 'active',
      sessionAlive: true,
    });

    expect(screen.queryByText(/fallback:/i)).not.toBeInTheDocument();
    expect(screen.getByText('Spawning...')).toBeInTheDocument();
  });
});

describe('ConversationRow overflow-menu focus return (PAN-3941)', () => {
  it('returns focus to the kebab when the menu was opened from the kebab', () => {
    renderRow({});

    const kebab = screen.getByLabelText('More actions for Test conversation');
    fireEvent.click(kebab);
    const menu = screen.getByRole('menu', { name: 'Actions for Test conversation' });

    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Actions for Test conversation' })).not.toBeInTheDocument();
    expect(kebab).toHaveFocus();
  });

  it('returns focus to the row when the menu was opened by right-click', () => {
    renderRow({});

    const row = screen.getByText('Test conversation').closest('button');
    expect(row).not.toBeNull();
    fireEvent.contextMenu(row!);
    const menu = screen.getByRole('menu', { name: 'Actions for Test conversation' });

    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Actions for Test conversation' })).not.toBeInTheDocument();
    expect(row).toHaveFocus();
  });
});

describe('ConversationRow pull request badge (PAN-3822)', () => {
  const link = {
    host: 'github.com',
    repository: 'eltmon/overdeck',
    number: 42,
    url: 'https://github.com/eltmon/overdeck/pull/42',
    source: 'branch' as const,
    linkedAt: '2026-09-20T00:00:00.000Z',
    dismissedAt: null,
    snapshot: {
      state: 'merged' as const,
      isDraft: false,
      title: 'Ship it',
      headBranch: 'feature/pan-42',
      baseBranch: 'main',
      reviewState: 'approved' as const,
      checks: 'green' as const,
      mergeable: null,
      additions: null,
      deletions: null,
      changedFiles: null,
      author: null,
      updatedAt: null,
      mergedAt: '2026-09-20T01:00:00.000Z',
      closedAt: null,
      syncedAt: '2026-09-20T02:00:00.000Z',
    },
  };

  it('renders the effective PR from its snapshot and opens it without selecting the row', () => {
    const onSelect = vi.fn();
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(
      <ConversationRow
        conv={{ ...conversation, pullRequest: link, pullRequestCount: 2 }}
        isSelected={false}
        onSelect={onSelect}
        mutations={mutations}
      />,
    );

    // PAN-6564: a flat row's narrow meta tail takes the compact mark — the
    // tone's text colour, no icon or border; the +N count is in the tooltip.
    const badge = screen.getByRole('link', { name: /eltmon\/overdeck #42 · merged/ });
    expect(badge).toHaveAttribute('data-tone', 'success');
    expect(badge).toHaveClass('text-success-foreground');
    expect(badge).not.toHaveClass('badge-bg-success');
    expect(badge).toHaveTextContent(/^#42$/);
    expect(badge.querySelector('svg')).toBeNull();
    expect(badge).toHaveAttribute('title', expect.stringContaining('+1 more linked'));

    fireEvent.click(badge);
    expect(openSpy).toHaveBeenCalledWith('https://github.com/eltmon/overdeck/pull/42', '_blank', 'noopener,noreferrer');
    expect(onSelect).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  it('keeps the full badge, with icon, border and +N, on a nested row', () => {
    renderRow({ pullRequest: link, pullRequestCount: 2 }, { variant: 'nested' });
    const badge = screen.getByRole('link', { name: /eltmon\/overdeck #42 · merged/ });
    expect(badge).toHaveClass('badge-bg-success');
    expect(badge.querySelector('svg')).not.toBeNull();
    expect(badge).toHaveTextContent('+1');
  });

  it('uses the warning tone for an open PR with changes requested', () => {
    renderRow({ pullRequest: { ...link, snapshot: { ...link.snapshot, state: 'open', reviewState: 'changes-requested' } } });
    expect(screen.getByRole('link', { name: /#42 · open/ })).toHaveAttribute('data-tone', 'warning');
  });

  it('renders no badge when the conversation has no linked PR', () => {
    renderRow({ pullRequest: null });
    expect(screen.queryByRole('link', { name: /#\d+/ })).not.toBeInTheDocument();
  });

  it('links a pull request from the action menu inline input', () => {
    vi.mocked(mutations.linkPullRequest).mockClear();
    renderRow({ pullRequest: null });
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    expect(screen.queryByText(/^Unlink #/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Link pull request…'));
    const input = screen.getByLabelText('Pull request URL or #42');
    fireEvent.change(input, { target: { value: ' #42 ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(mutations.linkPullRequest).toHaveBeenCalledWith({ name: 'test-conversation', ref: '#42' });
    expect(screen.queryByRole('menu', { name: 'Actions for Test conversation' })).not.toBeInTheDocument();
  });

  it('unlinks the effective pull request from the action menu', () => {
    vi.mocked(mutations.unlinkPullRequest).mockClear();
    renderRow({ pullRequest: link });
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    fireEvent.click(screen.getByText('Unlink #42'));

    expect(mutations.unlinkPullRequest).toHaveBeenCalledWith({ name: 'test-conversation', ref: 'https://github.com/eltmon/overdeck/pull/42' });
  });
});

describe('ConversationRow lanes and successors (PAN-4223 WI-10)', () => {
  function renderLineage(overrides: Partial<Conversation>, props: { variant?: 'flat' | 'nested'; orphanOf?: number | null; flattenedFrom?: number | null } = {}) {
    render(
      <ConversationRow
        conv={{ ...conversation, ...overrides }}
        isSelected={false}
        onSelect={vi.fn()}
        mutations={mutations}
        {...props}
      />,
    );
  }

  it('labels a nested critic lane and shows its DONE report badge', () => {
    renderLineage(
      { parentConversationId: 7, gauntletRun: 'hotel', laneKey: '663', laneRole: 'critic', laneIteration: 1, laneReport: { seq: 1, at: 'x', status: 'done' } },
      { variant: 'nested' },
    );
    expect(screen.getByText('C 663 i1')).toBeInTheDocument();
    const badge = screen.getByText('DONE');
    expect(badge.className).toContain('badge-bg-state-done');
    expect(screen.queryByText(/continues ←/)).not.toBeInTheDocument();
  });

  it('links a successor back to its predecessor', () => {
    renderLineage({ parentConversationId: 42, parentConversationName: 'Design review' });
    const link = screen.getByRole('link', { name: 'Continued from Design review' });
    expect(link).toHaveAttribute('href', '/conv/42');
  });

  it('marks a flattened successor and a flattened lane with their real parent', () => {
    renderLineage({ parentConversationId: 9 }, { variant: 'nested', flattenedFrom: 9 });
    expect(screen.getByRole('link', { name: 'Continued from conversation 9' })).toHaveAttribute('href', '/conv/9');
    expect(screen.queryByText(/continues ←/)).not.toBeInTheDocument();
  });

  it('marks a flattened lane and an orphan lane as lanes of their parent', () => {
    renderLineage({ parentConversationId: 15, gauntletRun: 'hotel', laneKey: 'n1', laneRole: 'builder' }, { variant: 'nested', flattenedFrom: 15 });
    expect(screen.getByText('lane of #15 · hotel')).toBeInTheDocument();
  });

  it('marks an orphan lane rendered at top level', () => {
    renderLineage({ parentConversationId: 99, gauntletRun: 'hotel', laneKey: 'lost', laneRole: 'builder' }, { orphanOf: 99 });
    expect(screen.getByText('lane of #99 · hotel')).toBeInTheDocument();
  });
});

describe('ConversationRow verdict badges (PAN-4223 WI-22)', () => {
  function renderVerdict(overrides: Partial<Conversation>, props: { variant?: 'flat' | 'nested'; flattenedFrom?: number | null; criticOf?: number | null } = {}) {
    render(
      <ConversationRow
        conv={{ ...conversation, parentConversationId: 1, gauntletRun: 'hotel', laneKey: '663', laneIteration: 1, ...overrides }}
        isSelected={false}
        onSelect={vi.fn()}
        mutations={mutations}
        {...props}
      />,
    );
  }

  it('shows a critic verdict with its defect count, neutral for NOT_YET', () => {
    renderVerdict({ laneRole: 'critic', laneVerdict: { value: 'NOT_YET', defects: 7 }, laneReport: { seq: 1, at: 'x', status: 'done' } }, { variant: 'nested' });
    const badge = screen.getByText('NOT_YET 7');
    expect(badge.className).not.toContain('badge-bg-state');
    expect(screen.queryByText('DONE')).not.toBeInTheDocument();
  });

  it('shows PENDING for a critic without a verdict yet', () => {
    renderVerdict({ laneRole: 'verifier', laneVerdict: { value: 'pending', defects: null } }, { variant: 'nested' });
    expect(screen.getByText('PENDING')).toBeInTheDocument();
  });

  it('links a builder\'s latest verdict to its critic, in the done tone for WOWED', () => {
    renderVerdict({ laneRole: 'builder', laneLatestVerdict: { value: 'WOWED', defects: null, criticId: 42, criticRoute: '42' } }, { variant: 'nested' });
    const link = screen.getByRole('link', { name: 'open critic #42' });
    expect(link).toHaveAttribute('href', '/conv/42');
    expect(link).toHaveTextContent('WOWED');
    expect(link.className).toContain('badge-bg-state-done');
  });

  it('links a builder\'s latest verdict to a remote critic by its linked route', () => {
    renderVerdict({ laneRole: 'builder', laneLatestVerdict: { value: 'PASS', defects: 0, criticId: null, criticRoute: '@env-fly/c-fly' } }, { variant: 'nested' });
    const link = screen.getByRole('link', { name: 'open critic @env-fly/c-fly' });
    expect(link).toHaveAttribute('href', '/conv/@env-fly/c-fly');
    expect(link).toHaveTextContent('PASS');
  });

  it('marks a flattened critic as the critic of its builder', () => {
    renderVerdict({ laneRole: 'critic', criticOfConversationId: 9 }, { variant: 'nested', flattenedFrom: 9, criticOf: 9 });
    expect(screen.getByText('critic of #9 · hotel')).toBeInTheDocument();
  });
});

describe('ConversationRow vault continuity badge (PAN-4447)', () => {
  it('conversation-row-chip.ac1: a continued-elsewhere row renders "continued on laptop"', () => {
    renderRow({ vaultContinuity: { kind: 'continued-elsewhere', vaultId: 'v-1', ownerLabel: 'laptop' } });
    expect(screen.getByTestId('vault-continuity-badge')).toHaveTextContent('continued on laptop');
  });

  it('conversation-row-chip.ac2: a forked-locally row renders "continued on laptop" with the fork id8 in its title', () => {
    renderRow({
      vaultContinuity: { kind: 'forked-locally', forkVaultId: 'fork12345678', parentVaultId: 'v-1', parentOwnerLabel: 'laptop' },
    });
    const badge = screen.getByTestId('vault-continuity-badge');
    expect(badge).toHaveTextContent('continued on laptop');
    expect(badge.getAttribute('title')).toContain('saved as a fork (fork1234)');
  });

  it('conversation-row-chip.ac3: vaultContinuity null renders no badge; a browse row still renders its owner badge', () => {
    renderRow({ vaultContinuity: null });
    expect(screen.queryByTestId('vault-continuity-badge')).not.toBeInTheDocument();

    renderRow({ origin: 'vault', vaultOwnerLabel: 'laptop', vaultContinuity: null });
    expect(screen.getAllByTestId('vault-owner-badge')[0]).toHaveTextContent('from laptop');
  });
});

describe('ConversationRow Continue on another device (PAN-4455 WI-11)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a local row\'s menu opens the dialog for that conversation', () => {
    useContinueOnDeviceStore.setState({ target: null });
    renderRow({});
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Continue on another device' }));
    expect(useContinueOnDeviceStore.getState().target).toMatchObject({ name: 'test-conversation', id: 1, viewMode: 'conversation' });
    expect(screen.queryByRole('menu', { name: 'Actions for Test conversation' })).not.toBeInTheDocument();
  });

  it('a vault browse row\'s menu has no Continue on another device item', () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ running: false, state: 'off' }), { status: 200 }))));
    renderRow({ origin: 'vault', name: 'vault-12345678-aaaa-4bbb-8ccc-dddddddddddd', vaultOwnerLabel: 'laptop' });
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    expect(screen.getByRole('menu', { name: 'Actions for Test conversation' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Continue on another device' })).toBeNull();
  });
});

describe('ConversationRow Check for new conversations (PAN-4455 WI-12)', () => {
  const VAULT_ROW = { origin: 'vault' as const, name: 'vault-12345678-aaaa-4bbb-8ccc-dddddddddddd', vaultOwnerLabel: 'laptop' };

  function mockVault(running: boolean) {
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/vault/status') return Promise.resolve(new Response(JSON.stringify({ running, state: 'ready' }), { status: 200 }));
      if (url === '/api/vault/sync' && init?.method === 'POST') return Promise.resolve(new Response(JSON.stringify({ running, state: 'ready' }), { status: 200 }));
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a vault row\'s menu shows the item when the vault service runs, and clicking it posts /api/vault/sync', async () => {
    const fetchMock = mockVault(true);
    renderRow(VAULT_ROW);
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Check for new conversations' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/vault/sync', expect.objectContaining({ method: 'POST' })));
  });

  it('a vault row\'s menu has no item when the vault service is not running', async () => {
    const fetchMock = mockVault(false);
    renderRow(VAULT_ROW);
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/vault/status'));
    expect(screen.queryByRole('menuitem', { name: 'Check for new conversations' })).toBeNull();
  });

  it('a local row never shows the item or reads the vault status', () => {
    const fetchMock = mockVault(true);
    renderRow({});
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    expect(screen.queryByRole('menuitem', { name: 'Check for new conversations' })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('ConversationRow leaving state (PAN-4626)', () => {
  function renderRowWithMutations(
    overrides: Partial<ConversationMutations>,
    convOverrides?: Partial<Conversation>,
    variant?: 'flat' | 'nested',
  ) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rowMutations: ConversationMutations = { ...mutations, ...overrides };
    const onSelect = vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <ConversationRow
          conv={{ ...conversation, ...convOverrides }}
          isSelected={false}
          onSelect={onSelect}
          mutations={rowMutations}
          variant={variant}
        />
      </QueryClientProvider>,
    );
    return { mutations: rowMutations, onSelect };
  }

  it('dims and marks the row busy while archive-pending, with no working spinner or title shimmer', () => {
    renderRowWithMutations({ isArchivePending: vi.fn(() => true) });

    const root = screen.getByText('Test conversation').closest('button');
    expect(root).toHaveClass(styles.conversationRowLeaving);
    expect(root).toHaveAttribute('aria-busy', 'true');
    expect(root?.querySelector(`.${styles.conversationWorkingSpinner}`)).toBeNull();
    expect(screen.getByText('Test conversation')).not.toHaveClass(styles.titleRegenerating);
  });

  it('dims the row and shows an inert stop spinner while stop-pending', () => {
    const { mutations: rowMutations } = renderRowWithMutations(
      { isStopPending: vi.fn(() => true) },
      { sessionAlive: true },
    );

    const root = screen.getByText('Test conversation').closest('button');
    expect(root).toHaveClass(styles.conversationRowLeaving);

    const stopSpan = screen.getByLabelText('Stopping agent for test-conversation');
    expect(stopSpan).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(stopSpan);
    fireEvent.keyDown(stopSpan, { key: 'Enter' });
    expect(rowMutations.stop).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Stop agent for test-conversation')).toBeNull();
  });

  it('does nothing on click while leaving', () => {
    const { onSelect } = renderRowWithMutations({ isArchivePending: vi.fn(() => true) });

    fireEvent.click(screen.getByText('Test conversation').closest('button')!);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('flat row: replaces the meta line with "Archiving…" while archive-pending', () => {
    renderRowWithMutations({ isArchivePending: vi.fn(() => true) });

    expect(screen.getByText('Archiving…')).toBeInTheDocument();
    expect(screen.getByTestId('conversation-meta-line')).toHaveTextContent('Archiving…');
  });

  it('flat row: shows "Stopping…" while stop-pending', () => {
    renderRowWithMutations({ isStopPending: vi.fn(() => true) }, { sessionAlive: true });

    expect(screen.getByText('Stopping…')).toBeInTheDocument();
  });

  it('nested row: appends "Archiving…" after the title while archive-pending', () => {
    renderRowWithMutations({ isArchivePending: vi.fn(() => true) }, undefined, 'nested');

    expect(screen.getByText('Archiving…')).toBeInTheDocument();
    expect(screen.getByText('Test conversation')).toBeInTheDocument();
  });

  it('shows a disabled, "Archiving…" menu item while archive-pending', () => {
    renderRowWithMutations({ isArchivePending: vi.fn(() => true) });

    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    const item = screen.getByRole('menuitem', { name: 'Archiving…' });
    expect(item).toBeDisabled();
  });

  it('confirming the Archive dialog calls mutations.archive once with the name', async () => {
    const archive = vi.fn();
    renderRowWithMutations({ archive, isArchivePending: vi.fn(() => false) });

    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Archive' }));

    await waitFor(() => expect(archive).toHaveBeenCalledTimes(1));
    expect(archive).toHaveBeenCalledWith('test-conversation');
  });
});

describe('ConversationRow schedule badge (PAN-4657 badge-row)', () => {
  const FIXED_NOW = new Date(2026, 10, 1, 12, 0, 0, 0);
  const NEXT_RUN_ISO = new Date(2026, 10, 3, 9, 0, 0, 0).toISOString();

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders the badge with a pluralized title and formatLocalWhen text when scheduleCount is 2', () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    renderRow({ nextScheduledRunAt: NEXT_RUN_ISO, scheduleCount: 2 });
    const badge = screen.getByTestId('schedule-badge');
    expect(badge.getAttribute('title')).toMatch(/^2 active schedules · next run/);
    expect(badge).toHaveTextContent(formatLocalWhen(NEXT_RUN_ISO, FIXED_NOW));
  });

  it('renders a singular title when scheduleCount is 1', () => {
    renderRow({ nextScheduledRunAt: NEXT_RUN_ISO, scheduleCount: 1 });
    const badge = screen.getByTestId('schedule-badge');
    expect(badge.getAttribute('title')).toMatch(/^1 active schedule ·/);
  });

  it('renders no badge when there is no scheduled run', () => {
    renderRow({ nextScheduledRunAt: null, scheduleCount: 0 });
    expect(screen.queryByTestId('schedule-badge')).not.toBeInTheDocument();
  });
});

describe('ConversationRow schedule menu item (PAN-4657 menu-wiring)', () => {
  afterEach(() => {
    act(() => useScheduleDialogStore.getState().close());
  });

  it('opens the schedule dialog store for a local conversation from the overflow menu', () => {
    renderRow({ origin: 'local' });
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    fireEvent.click(screen.getByText('Schedule…'));

    expect(useScheduleDialogStore.getState().conversationName).toBe('test-conversation');
    expect(screen.queryByRole('menu', { name: 'Actions for Test conversation' })).not.toBeInTheDocument();
  });

  it('renders no "Schedule…" item for a vault row', () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ running: false, state: 'off' }), { status: 200 }))));
    renderRow({ origin: 'vault' });
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    expect(screen.queryByText('Schedule…')).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

describe('ConversationRow pane badge (PAN-5343 H-D18)', () => {
  it('shows the split leaf number with its title', () => {
    renderRow({}, { paneSlot: 2 });
    const badge = screen.getByTestId('conversation-pane-slot');
    expect(badge).toHaveTextContent('2');
    expect(badge).toHaveAttribute('title', 'Shown in pane 2');
  });

  it('shows no badge without a pane slot', () => {
    renderRow({});
    expect(screen.queryByTestId('conversation-pane-slot')).not.toBeInTheDocument();
  });
});

describe('ConversationRow open-beside controls (PAN-5343 H-D5)', () => {
  it('the Beside control calls onOpenBeside and not onSelect', () => {
    const onOpenBeside = vi.fn();
    const onSelect = vi.fn();
    renderRow({}, { onOpenBeside, onSelect });
    fireEvent.click(screen.getByRole('button', { name: 'Open beside' }));
    expect(onOpenBeside).toHaveBeenCalledWith(conversation.name);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('has no Beside control or menu items without the openers', () => {
    renderRow({});
    expect(screen.queryByRole('button', { name: 'Open beside' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    expect(screen.queryByText('Open beside')).not.toBeInTheDocument();
    expect(screen.queryByText('Open in its project')).not.toBeInTheDocument();
  });

  it('the row menu shows Open beside and Open in its project', () => {
    const onOpenBeside = vi.fn();
    const onOpenInProject = vi.fn();
    renderRow({}, { onOpenBeside, onOpenInProject });
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    const menu = screen.getByRole('menu', { name: 'Actions for Test conversation' });
    fireEvent.click(within(menu).getByText('Open in its project'));
    expect(onOpenInProject).toHaveBeenCalledWith(conversation.name);

    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    fireEvent.click(within(screen.getByRole('menu', { name: 'Actions for Test conversation' })).getByText('Open beside'));
    expect(onOpenBeside).toHaveBeenCalledWith(conversation.name);
  });
});

describe('ConversationRow hover action group (PAN-5414)', () => {
  it('groups the Beside and kebab buttons under one conversationActions parent', () => {
    renderRow({}, { onOpenBeside: vi.fn() });
    const group = screen.getByTestId('conversation-actions');
    expect(group).toHaveClass(styles.conversationActions);
    expect(within(group).getByRole('button', { name: 'Open beside' })).toBeInTheDocument();
    expect(within(group).getByLabelText('More actions for Test conversation')).toBeInTheDocument();
  });

  it('groups only the kebab under conversationActions when there is no Beside opener', () => {
    renderRow({});
    const group = screen.getByTestId('conversation-actions');
    expect(group).toHaveClass(styles.conversationActions);
    expect(within(group).queryByRole('button', { name: 'Open beside' })).not.toBeInTheDocument();
    expect(within(group).getByLabelText('More actions for Test conversation')).toBeInTheDocument();
  });

  it('groups the kebab under conversationActions on a nested row too', () => {
    renderRow({}, { variant: 'nested' });
    const group = screen.getByTestId('conversation-actions');
    expect(group).toHaveClass(styles.conversationActions);
    expect(within(group).getByLabelText('More actions for Test conversation')).toBeInTheDocument();
  });

  it('holds the group open with conversationActionsOpen while the menu is open', () => {
    renderRow({});
    const group = screen.getByTestId('conversation-actions');
    expect(group).not.toHaveClass(styles.conversationActionsOpen);
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    expect(group).toHaveClass(styles.conversationActionsOpen);
  });
});

describe('ConversationRow right-padding reservation (PAN-5414)', () => {
  it('adds conversationItemFavorited on a flat favorited row, not on an unfavorited one', () => {
    renderRow({ isFavorited: true });
    expect(screen.getByTitle(conversation.name)).toHaveClass(styles.conversationItemFavorited);
  });

  it('omits conversationItemFavorited on a flat unfavorited row', () => {
    renderRow({ isFavorited: false });
    expect(screen.getByTitle(conversation.name)).not.toHaveClass(styles.conversationItemFavorited);
  });

  it('never adds conversationItemFavorited on a nested favorited row', () => {
    renderRow({ isFavorited: true }, { variant: 'nested' });
    expect(screen.getByTitle(conversation.name)).not.toHaveClass(styles.conversationItemFavorited);
  });

  it('adds conversationItemMenuOpen to a flat row once its kebab menu is opened', () => {
    renderRow({});
    const row = screen.getByTitle(conversation.name);
    expect(row).not.toHaveClass(styles.conversationItemMenuOpen);
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    expect(row).toHaveClass(styles.conversationItemMenuOpen);
  });
});

describe('ConversationRow drag onto a pane (PAN-5343 H-D8)', () => {
  it('is draggable with a deck key and records the drag', async () => {
    const { useConversationDragStore, CONVERSATION_DRAG_TYPE } = await import('../../Stage/conversationDragStore');
    renderRow({}, { dragDeckKey: 'dfai' });
    const row = screen.getByTitle(conversation.name);
    expect(row).toHaveAttribute('draggable', 'true');
    const setData = vi.fn();
    fireEvent.dragStart(row, { dataTransfer: { setData, effectAllowed: '' } });
    expect(setData).toHaveBeenCalledWith(CONVERSATION_DRAG_TYPE, conversation.name);
    expect(useConversationDragStore.getState().dragging).toEqual({ name: conversation.name, deckKey: 'dfai' });
    fireEvent.dragEnd(row);
    expect(useConversationDragStore.getState().dragging).toBeNull();
  });

  it('is not draggable without a deck key', () => {
    renderRow({});
    expect(screen.getByTitle(conversation.name)).not.toHaveAttribute('draggable');
  });
});

describe('ConversationRow awaiting-input indicator (PAN-5541 D13)', () => {
  it('opens the conversation for an agent-request kind, never requestReopen', async () => {
    const { useAskUserQuestionUiStore } = await import('../../../lib/askUserQuestionUiStore');
    useAskUserQuestionUiStore.setState({ reopenId: null, reopenNonce: 0 });
    const onSelect = vi.fn();
    renderRow({ pendingInputCount: 1, pendingInputKinds: ['secretRequest'] }, { onSelect });

    fireEvent.click(screen.getByRole('button', { name: 'Secret requested — click to answer' }));

    expect(onSelect).toHaveBeenCalledWith(conversation.name);
    expect(useAskUserQuestionUiStore.getState().reopenId).toBeNull();
  });

  it('still reopens the dialog for an askUserQuestion kind', async () => {
    const { useAskUserQuestionUiStore } = await import('../../../lib/askUserQuestionUiStore');
    useAskUserQuestionUiStore.setState({ reopenId: null, reopenNonce: 0 });
    const onSelect = vi.fn();
    renderRow({ pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'] }, { onSelect });

    fireEvent.click(screen.getByRole('button', { name: 'Question waiting — click to answer' }));

    expect(useAskUserQuestionUiStore.getState().reopenId).toBe(conversation.name);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('prefers requestReopen when askUserQuestion is mixed with an agent-request kind', async () => {
    const { useAskUserQuestionUiStore } = await import('../../../lib/askUserQuestionUiStore');
    useAskUserQuestionUiStore.setState({ reopenId: null, reopenNonce: 0 });
    const onSelect = vi.fn();
    renderRow({ pendingInputCount: 2, pendingInputKinds: ['askUserQuestion', 'secretRequest'] }, { onSelect });

    fireEvent.click(screen.getByTitle(/— click to answer$/));

    expect(useAskUserQuestionUiStore.getState().reopenId).toBe(conversation.name);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

// PAN-6057 limited-marks.ac2
describe('ConversationRow usage-limit mark', () => {
  afterEach(() => publishUsageLimitHold({ entries: [], run: null, autoResumeEnabled: true }));

  it('marks a held conversation and says when it continues', () => {
    publishUsageLimitHold({
      entries: [{
        id: conversation.name, kind: 'conversation', session: conversation.tmuxSession, label: 'x', issueId: null, role: null,
        resumeMode: 'auto', window: 'session', headline: 'Codex usage limit reached', resetsAt: '2099-01-01T15:00:00.000Z',
        resetsAtText: null, resetSource: 'rollout-rate-limits', since: '2026-12-05T11:00:00.000Z', state: 'blocked', detection: 'transcript',
      }],
      run: null,
      autoResumeEnabled: true,
    });
    renderRow({});
    expect(screen.getByTestId('usage-limit-mark').getAttribute('title')).toMatch(/^Continues automatically at /);
    expect(screen.getByText('Limited')).toBeInTheDocument();
  });

  it('shows no mark for an unheld conversation', () => {
    renderRow({});
    expect(screen.queryByTestId('usage-limit-mark')).toBeNull();
  });
});

describe('ConversationRow status slot (PAN-6564)', () => {
  it('draws an idle session as a neutral filled dot, never --success', () => {
    expect(styles.conversationDotIdle).toBeTruthy();
    expect(styles.conversationDotHollow).toBeTruthy();
    expect(styles.conversationStatusError).toBeTruthy();
    renderRow({ sessionAlive: true });
    const dot = screen.getByLabelText('Idle: test-conversation');
    expect(dot).toHaveClass(styles.conversationDotIdle);
    expect(dot.getAttribute('style') ?? '').not.toContain('--success');
    expect(document.querySelector('[style*="--success"]')).toBeNull();
  });

  it('draws an ended session as a hollow ring', () => {
    renderRow({ sessionAlive: false });
    expect(screen.getByLabelText('Ended: test-conversation')).toHaveClass(styles.conversationDotHollow);
  });

  it('shows a spawn failure in the status slot', () => {
    renderRow({ sessionAlive: false, spawnError: 'harness not found' });
    const glyph = screen.getByLabelText(/Spawn failed/);
    expect(glyph).toHaveClass(styles.conversationStatusError);
    expect(glyph.closest('[data-status-kind]')).toHaveAttribute('data-status-kind', 'error');
  });

  it('draws an in-flight handoff fork as forking, not ended', () => {
    renderRow({ sessionAlive: false, forkStatus: 'handoff' } as Partial<Conversation>);
    expect(screen.getByLabelText('Forking test-conversation')).toHaveClass(styles.conversationWorkingSpinner);
    expect(screen.queryByLabelText('Ended: test-conversation')).not.toBeInTheDocument();
    expect(screen.getByText('Handing off...')).toBeInTheDocument();
  });

  it('keeps the working label and draws it in the live colour class', () => {
    renderRow({ sessionAlive: true, isWorking: true });
    expect(screen.getByLabelText('Agent working in test-conversation')).toHaveClass(styles.conversationWorkingSpinner);
  });

  it('puts the glyph in a fixed-width slot on flat and nested rows', () => {
    renderRow({ sessionAlive: true });
    expect(document.querySelector('[data-status-kind="idle"]')).toHaveClass(styles.conversationStatusSlot);
  });

  it('shows the waiting-on-background-tasks glyph and label (PAN-7020)', () => {
    renderRow({ status: 'active', sessionAlive: true, runningBackgroundTaskCount: 1 } as Partial<Conversation>);
    const glyph = screen.getByLabelText('Waiting on 1 background task: test-conversation');
    expect(glyph.closest('[data-status-kind]')).toHaveAttribute('data-status-kind', 'live');
    expect(screen.getByText('Waiting')).toBeInTheDocument();
  });

  it('shows the idle dot when the background task count is 0 (PAN-7020)', () => {
    renderRow({ status: 'active', sessionAlive: true, runningBackgroundTaskCount: 0 } as Partial<Conversation>);
    expect(screen.getByLabelText('Idle: test-conversation')).toBeInTheDocument();
  });
});

describe('successor presentation', () => {
  it.each([false, true])('keeps fallback details on a successor (live: %s)', sessionAlive => {
    renderRow({ parentConversationId: 42, forkFallbackReason: 'handoff rejected', sessionAlive }, { variant: 'successor' });
    const warning = screen.getByTitle(/summary fork.*handoff rejected/);
    expect(warning).toHaveTextContent(/fallback: handoff rejected/i);
    expect(warning.title).toContain('.rejected.md');
    expect(warning.querySelector('svg')).toBeNull();
  });

  it('announces stalled successor status with one visual status indicator', () => {
    renderRow({ parentConversationId: 42, stalledSince: '2026-12-01T00:00:00Z' }, { variant: 'successor' });
    expect(screen.getByLabelText('Agent stalled in test-conversation')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-status-kind="stuck"]')).toHaveLength(1);
  });

  it('renders readable successor ancestry with provider metadata and a neutral Latest marker', () => {
    renderRow({ parentConversationId: 42, parentConversationName: 'source', harness: 'codex', model: 'gpt-5.5', forkStatus: 'failed' },
      { variant: 'successor', parentLabel: 'Design review with a long title', latest: true });
    expect(screen.getByRole('link', { name: 'Continued from Design review with a long title' })).toHaveAttribute('href', '/conv/42');
    expect(screen.getByTestId('conversation-provider-tag')).toHaveTextContent('GPT-5.5');
    expect(screen.getByText('Latest')).toBeInTheDocument();
    expect(screen.getByTitle('test-conversation')).toBeInTheDocument();
  });
});

describe('Move to main list', () => {
  it.each(['overflow', 'context'])('offers single detach from the %s menu on a failed successor', (entry) => {
    vi.mocked(mutations.detach).mockClear();
    renderRow({ parentConversationId: 42, forkStatus: 'failed' });
    if (entry === 'overflow') fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    else fireEvent.contextMenu(screen.getByTitle('test-conversation'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to main list' }));
    expect(mutations.detach).toHaveBeenCalledExactlyOnceWith('test-conversation');
  });
  it.each([{ laneKey: 'builder' }, { origin: 'vault' as const }, { releasedTo: 'other' }])('does not offer detach for restricted row %j', extra => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ running: false, state: 'off' }), { status: 200 }))));
    renderRow({ parentConversationId: 42, ...extra });
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    expect(screen.queryByRole('menuitem', { name: 'Move to main list' })).not.toBeInTheDocument();
  });
});

describe('Detach all successors', () => {
  it.each(['overflow', 'context'])('offers bulk detach on a nested parent in the %s menu using the server count', (entry) => {
    vi.mocked(mutations.detach).mockClear();
    renderRow({ parentConversationId: 42, directSuccessorCount: 2 });
    if (entry === 'overflow') fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    else fireEvent.contextMenu(screen.getByTitle('test-conversation'));
    const action = screen.getByRole('menuitem', { name: 'Detach all successors' });
    expect(action).toHaveAccessibleDescription('Move direct successors, including archived conversations, to the main list.');
    fireEvent.click(action);
    expect(mutations.detach).toHaveBeenCalledExactlyOnceWith('test-conversation', 'detach-successors');
  });
  it('keeps the bulk action available for a lane parent with archived-only successors', () => {
    renderRow({ laneKey: 'builder', directSuccessorCount: 1 });
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    expect(screen.getByRole('menuitem', { name: 'Detach all successors' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Move to main list' })).not.toBeInTheDocument();
  });
  it('disables both detach actions while a mutation is pending', () => {
    vi.mocked(mutations.isDetachPending).mockReturnValueOnce(true).mockReturnValueOnce(true);
    renderRow({ parentConversationId: 42, directSuccessorCount: 1 });
    fireEvent.click(screen.getByLabelText('More actions for Test conversation'));
    expect(screen.getByRole('menuitem', { name: 'Move to main list' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'Detach all successors' })).toBeDisabled();
  });
});

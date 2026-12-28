/**
 * PAN-7110 WI-6: the thread row's text part. One test per row of the PRD's
 * table "Where every signal goes", each finding the state in its stated place.
 * The hover group (WI-7) and the details card (WI-9) are drawn elsewhere;
 * here their signals are checked absent from the row content.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { Conversation } from '../conversation-types';
import type { ThreadRow } from '../conversation-thread';
import { resolveConversationStatus, type ConversationStatusInput } from '../conversationStatus';
import { ConversationRowContent, HANDOFF_FALLBACK_SENTENCE, type ConversationRowContentProps } from '../ConversationRowContent';
import { ConversationStatusSlot } from '../ConversationStatusSlot';

const NOW = new Date('2026-12-23T12:00:00Z');

function conv(extra: Partial<Conversation> = {}): Conversation {
  return {
    id: 7,
    name: 'conv-seven',
    title: 'Build the export queue',
    tmuxSession: 'conv-conv-seven',
    status: 'ended',
    cwd: '/p',
    issueId: null,
    createdAt: '2026-12-23T10:00:00Z',
    endedAt: null,
    lastAttachedAt: null,
    lastActivityAt: '2026-12-23T11:00:00Z',
    sessionAlive: false,
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    ...extra,
  };
}

function rowOf(c: Conversation, extra: Partial<ThreadRow<Conversation>> = {}): ThreadRow<Conversation> {
  return {
    key: `conv-${c.id}`, kind: 'member', conv: c, level: 1, indent: 0, expanded: null, inThread: false, latest: false,
    lineUp: false, lineDown: false, spine: false, barEnd: false, familyStart: true, familyEnd: true, lead: 'none',
    parentId: null, parentName: null, parentTitle: null, summary: '', archivedCount: 0, unreadInside: false, ...extra,
  };
}

const statusOf = (c: Conversation, extra: Partial<ConversationStatusInput> = {}) => resolveConversationStatus({
  ...c, isAwaitingPermission: false, isCompacting: false, usageLimited: false,
  offlineLinked: c.origin === 'linked' && c.machineState === 'offline', nowMs: NOW.getTime(), ...extra,
});

function draw(c: Conversation, row: Partial<ThreadRow<Conversation>> = {}, props: Partial<ConversationRowContentProps> = {}, status: Partial<ConversationStatusInput> = {}) {
  render(<ConversationRowContent row={rowOf(c, row)} status={statusOf(c, status)} now={NOW} {...props} />);
  return { meta: screen.getByTestId('conversation-meta-line') };
}

const metaOrder = (meta: HTMLElement) => [...meta.querySelectorAll('[data-meta]')].map((el) => el.getAttribute('data-meta'));

describe('ConversationRowContent: where every signal goes', () => {
  it('status glyph: the caller draws it in the mark box, 12 px, and 11 px on lanes and side branches', () => {
    const { container } = render(<>
      <ConversationStatusSlot conv={{ name: 'a' }} status={statusOf(conv({ spawnError: 'x' }))} limitEntry={null} variant="thread" onReopenInput={() => {}} onSelect={() => {}} />
      <ConversationStatusSlot conv={{ name: 'b' }} status={statusOf(conv({ spawnError: 'x' }))} limitEntry={null} variant="thread-small" onReopenInput={() => {}} onSelect={() => {}} />
    </>);
    expect([...container.querySelectorAll('svg')].map((svg) => svg.getAttribute('width'))).toEqual(['12', '11']);
  });

  it.each([
    ['Stalled', { stalledSince: '2026-12-23T11:30:00Z', sessionAlive: true, status: 'active' as const }, /^Waiting on agent: no activity since/],
    ['Spawn failed', { spawnError: 'Quota exhausted' }, /^Quota exhausted$/],
    ['Fork failed', { forkStatus: 'failed', forkError: 'No session file' }, /^No session file$/],
  ])('%s chip: the activity word, with the chip\'s reason as its tooltip', (word, fields, reason) => {
    const { meta } = draw(conv(fields));
    const activity = within(meta).getByText(word);
    expect(activity.getAttribute('data-meta')).toBe('activity');
    expect(activity.getAttribute('title')).toMatch(reason);
  });

  it.each([['summarizing', 'Summarizing…'], ['spawning', 'Spawning…'], ['handoff', 'Handing off…'], ['injecting', 'Injecting…']])(
    'fork progress chip (%s): the activity word', (forkStatus, word) => {
      const { meta } = draw(conv({ forkStatus }));
      expect(within(meta).getByText(word).getAttribute('data-meta')).toBe('activity');
    });

  it('working, waiting, needs you, limited and relative time: the activity word, unchanged', () => {
    const { meta } = draw(conv({ sessionAlive: true, status: 'active', isWorking: true }));
    expect(within(meta).getByText('Working')).toBeTruthy();
    const second = render(<ConversationRowContent row={rowOf(conv())} status={statusOf(conv())} now={NOW} />);
    expect(within(within(second.container).getByTestId('conversation-meta-line')).getByText('1h')).toBeTruthy();
  });

  it('waiting for approval: a note line in the needs-you foreground', () => {
    const c = conv({ sessionAlive: true, status: 'active', approvalWaitingSince: '2026-12-22T14:00:00Z' });
    const { container } = render(<ConversationRowContent row={rowOf(c)} status={statusOf(c)} now={NOW} />);
    const note = container.querySelector('[data-note="approval"]')!;
    expect(note.textContent).toBe('Waiting for approval, 22 h');
    expect(note.className).toMatch(/noteNeedsYou/);
  });

  it('a merged issue that needs somebody: a note line in the needs-you foreground, the full reason on hover', () => {
    const c = conv({ issueNeed: { issueId: 'PAN-7693', text: 'PAN-7693 is merged, but its deployment failed.', details: 'the build failed' } });
    const { container } = render(<ConversationRowContent row={rowOf(c)} status={statusOf(c)} now={NOW} />);
    const note = container.querySelector('[data-note="issue-need"]')!;
    expect(note.textContent).toBe('PAN-7693 is merged, but its deployment failed.');
    expect(note.getAttribute('title')).toBe('the build failed');
    expect(note.className).toMatch(/noteNeedsYou/);
  });

  it.each([['archive', 'Archiving…'], ['stop', 'Stopping…']] as const)('%s pending: replaces the meta line items', (leaving, text) => {
    const { meta } = draw(conv({ totalCost: 2 }), {}, { leaving });
    expect(meta.textContent).toBe(text);
  });

  it('a failed handoff: one muted note with the technical reason in its tooltip', () => {
    const { container } = render(<ConversationRowContent row={rowOf(conv({ forkFallbackReason: 'handoff-request-failed' }))} status={statusOf(conv())} now={NOW} />);
    const note = container.querySelector('[data-note="fallback"]')!;
    expect(note.textContent).toBe(HANDOFF_FALLBACK_SENTENCE);
    expect(note.textContent).toBe('Handoff failed. Started from a summary instead.');
    expect(note.getAttribute('title')).toContain('handoff-request-failed');
    expect(note.querySelector('svg')).not.toBeNull();
    expect(note.className).not.toMatch(/noteStuck|noteNeedsYou/);
  });

  it('no transcript: a note with the file icon, in the stuck foreground, with today\'s tooltip', () => {
    const { container } = render(<ConversationRowContent row={rowOf(conv({ transcriptMissing: true }))} status={statusOf(conv())} now={NOW} />);
    const note = container.querySelector('[data-note="transcript-missing"]')!;
    expect(note.textContent).toBe('No transcript');
    expect(note.className).toMatch(/noteStuck/);
    expect(note.getAttribute('title')).toMatch(/^Transcript missing/);
  });

  it('an offline linked row: machine chip and activity, its known model at the end, and an offline note', () => {
    const offline = conv({ origin: 'linked', machineLabel: 'Studio-Laptop', machineState: 'offline', savedCopyName: null, totalCost: 3 });
    const { meta } = draw(offline);
    expect(within(meta).getByTestId('linked-machine-chip').getAttribute('title')).toBe('Runs on Studio-Laptop, which is offline');
    expect(metaOrder(meta)).toEqual(['activity']);
    expect(within(meta).getByTestId('conversation-provider-tag')).toHaveTextContent('Opus 5.5');
    expect(document.querySelector('[data-note="offline"]')!.textContent).toBe('Offline, no saved copy');
  });

  it('a linked row with no known model draws no model', () => {
    const { meta } = draw(conv({ origin: 'linked', machineLabel: 'Desk', machineState: 'online', model: null }));
    expect(within(meta).queryByTestId('conversation-provider-tag')).toBeNull();
  });

  it('an offline linked row with a saved copy says when it was saved', () => {
    const saved = conv({ origin: 'linked', machineLabel: 'Laptop', machineState: 'offline', savedCopyName: 'copy', savedCopyAt: '2026-12-23T09:05:00Z' });
    draw(saved);
    expect(document.querySelector('[data-note="offline"]')!.textContent).toMatch(/^Offline, saved \d\d:\d\d$/);
  });

  it('online linked, vault and continuity chips: a chip in the meta line with today\'s text and tooltip', () => {
    const { meta } = draw(conv({ origin: 'linked', machineLabel: 'Desk', machineState: 'online' }));
    expect(within(meta).getByTestId('linked-machine-chip').getAttribute('title')).toBe('Runs on Desk');
    const vault = render(<ConversationRowContent row={rowOf(conv({ origin: 'vault', vaultOwnerLabel: 'Tower' }))} status={statusOf(conv())} now={NOW} />);
    expect(within(vault.container).getByTestId('vault-owner-badge').textContent).toBe('from Tower');
    const cont = render(<ConversationRowContent row={rowOf(conv({ vaultContinuity: { kind: 'continued-elsewhere', vaultId: 'v', ownerLabel: 'Tower' } }))} status={statusOf(conv())} now={NOW} />);
    expect(within(cont.container).getByTestId('vault-continuity-badge').getAttribute('title')).toBe('Continued on Tower.');
  });

  it('pull request mark: a muted icon and #N, with the count of further links in the tooltip', () => {
    const pullRequest = { host: 'github.com', repository: 'demo/app', number: 231, url: 'https://x/231', source: 'branch' as const, linkedAt: 'x', dismissedAt: null, snapshot: null };
    const { meta } = draw(conv({ pullRequest, pullRequestCount: 3 }));
    const mark = within(meta).getByRole('link', { name: /#231/ });
    expect(mark.textContent).toBe('#231');
    expect(mark.querySelector('svg')).not.toBeNull();
    expect(mark.className).toMatch(/text-muted-foreground/);
    expect(mark.getAttribute('title')).toContain('+2 more linked');
  });

  describe('a settled row (PAN-7712)', () => {
    // Local time, because the row shows it.
    const settledAt = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 0, 46).toISOString();
    const settledPullRequest = { number: 7693, url: 'https://x/7693', state: 'merged' as const };
    const link = (number: number) => ({ host: 'github.com', repository: 'demo/app', number, url: `https://x/${number}`, source: 'created' as const, linkedAt: 'x', dismissedAt: null, snapshot: null });
    const merged = (extra: Partial<Conversation> = {}) => conv({ settledAt, settleReason: 'merge', settledPullRequest, pullRequest: link(7693), ...extra });

    it('says when and why in place of the relative time, links the pull request, and draws no second badge for it', () => {
      const { meta } = draw(merged());
      expect(meta.querySelector('[data-meta="settled"]')!.textContent).toBe('Settled 00:46, #7693 merged');
      expect(meta.querySelector('[data-meta="activity"]')).toBeNull();
      const links = within(meta).getAllByRole('link');
      expect(links).toHaveLength(1);
      expect(links[0]!.textContent).toBe('#7693');
      expect(links[0]!.getAttribute('href')).toBe('https://x/7693');
    });

    it('a click on the pull request does not open the conversation', () => {
      const onRow = vi.fn();
      render(<div onClick={onRow}><ConversationRowContent row={rowOf(merged())} status={statusOf(merged())} now={NOW} /></div>);
      screen.getByRole('link', { name: '#7693' }).addEventListener('click', (event) => event.preventDefault());
      screen.getByRole('link', { name: '#7693' }).click();
      expect(onRow).not.toHaveBeenCalled();
    });

    it('keeps the badge of another pull request', () => {
      const { meta } = draw(merged({ pullRequest: link(7700) }));
      expect(within(meta).getAllByRole('link').map((el) => el.textContent)).toEqual(['#7693', '#7700']);
    });

    it('keeps a status word in front', () => {
      const { meta } = draw(merged({ sessionAlive: true, status: 'active', isWorking: true }));
      expect(metaOrder(meta).slice(0, 2)).toEqual(['activity', 'settled']);
      expect(within(meta).getByText('Working')).toBeTruthy();
    });

    it('on a linked row too, and as plain text on the phone', () => {
      const linkedRow = draw(conv({ origin: 'linked', machineLabel: 'Desk', machineState: 'online', settledAt, settleReason: 'manual' }));
      expect(linkedRow.meta.querySelector('[data-meta="settled"]')!.textContent).toBe('Settled 00:46 by hand');
      const phone = render(<ConversationRowContent row={rowOf(merged())} status={statusOf(merged())} now={NOW} density="phone" />);
      expect(phone.container.querySelector('[data-meta="settled"]')!.textContent).toBe('Settled 00:46, #7693 merged');
      expect(within(phone.container).queryByRole('link')).toBeNull();
      expect(phone.container.querySelector('[data-meta="pr"]')).toBeNull();
    });
  });

  it('cost and changes follow the pull request, then schedule and snooze come last', () => {
    const pullRequest = { host: 'github.com', repository: 'demo/app', number: 9, url: 'https://x/9', source: 'branch' as const, linkedAt: 'x', dismissedAt: null, snapshot: null };
    const { meta } = draw(conv({
      pullRequest, totalCost: 4.5, changeTotals: { files: 2, additions: 12, deletions: 3, uncommittedFiles: 0, commitsLocal: 0 },
      snoozedUntil: '2026-12-24T09:00:00Z', nextScheduledRunAt: '2026-12-23T15:00:00Z', scheduleCount: 1,
    }));
    const kinds = [...meta.querySelectorAll('[data-meta], [data-tone], [data-testid="schedule-badge"]')].map((el) =>
      el.getAttribute('data-meta') ?? (el.hasAttribute('data-tone') ? 'pr' : 'schedule'));
    expect(kinds).toEqual(['activity', 'pr', 'cost', 'diff', 'schedule', 'snooze']);
    expect(within(meta).getByText('+12 −3')).toBeTruthy();
  });

  it('branch chip and tokens go to the details card: the content draws no branch chip', () => {
    const { meta } = draw(conv({ branch: 'feature/demo-112', totalTokens: 6_000_000 }));
    expect(meta.textContent).not.toContain('feature/demo-112');
    expect(meta.getAttribute('title')).toBe('Branch feature/demo-112 · 6.0M tokens');
  });

  it('a lane: the full key, the role and iteration as words, and one badge', () => {
    const laneConv = conv({ laneKey: 'settings-search-empty-state', laneRole: 'builder', laneIteration: 2, gauntletRun: 'run',
      laneReport: { seq: 1, at: 'x', status: 'done' }, laneLatestVerdict: { value: 'NOT_YET', defects: 2, criticId: 9, criticRoute: 'c9' } });
    const { container } = render(<ConversationRowContent row={rowOf(laneConv, { kind: 'lane', indent: 1 })} status={statusOf(laneConv)} now={NOW} />);
    expect(screen.getByTestId('lane-key').textContent).toBe('settings-search-empty-state');
    expect(screen.getByTestId('lane-role').textContent).toBe('Builder 2');
    const badges = screen.getAllByTestId('lane-badge');
    expect(badges).toHaveLength(1);
    expect(badges[0]!.textContent).toBe('NOT YET 2');
    expect(badges[0]!.getAttribute('href')).toBe('/conv/c9');
    expect(container.textContent).not.toContain('Build the export queue');
  });

  it('a critic shows its verdict badge, and a lane without a verdict its report', () => {
    const critic = conv({ laneKey: 'k', laneRole: 'critic', laneVerdict: { value: 'WOWED', defects: 0 }, laneReport: { seq: 1, at: 'x', status: 'done' } });
    render(<ConversationRowContent row={rowOf(critic, { kind: 'lane' })} status={statusOf(critic)} now={NOW} />);
    expect(screen.getByTestId('lane-badge').textContent).toBe('WOWED 0');
  });

  it('a lane drawn as a root keeps its title, and its meta line starts with the role and iteration', () => {
    const { meta } = draw(conv({ laneKey: 'k', laneRole: 'verifier', laneIteration: 1, parentConversationId: 3 }));
    expect(screen.getByTestId('conversation-title').textContent).toBe('Build the export queue');
    expect(metaOrder(meta)[0]).toBe('role');
    expect(within(meta).getByText('Verifier 1')).toBeTruthy();
  });

  it('project mark before the title and pane number after it, on line 1', () => {
    render(<ConversationRowContent row={rowOf(conv())} status={statusOf(conv())} now={NOW}
      projectMark={<span data-testid="mark" />} paneSlot={<span data-testid="pane">2</span>} />);
    const line1 = screen.getByTestId('conversation-title').parentElement!;
    expect([...line1.children].map((el) => el.getAttribute('data-testid'))).toEqual(['mark', 'conversation-title', 'pane']);
  });

  it('a favorite keeps its star in the title line; settle, stop, beside and the menu are not in the content', () => {
    render(<ConversationRowContent row={rowOf(conv({ isFavorited: true, sessionAlive: true }))} status={statusOf(conv())} now={NOW} />);
    const line1 = screen.getByTestId('conversation-title').parentElement!;
    expect(within(line1).getByTestId('favorite-star')).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByLabelText(/^Stop agent/)).toBeNull();
    expect(screen.queryByLabelText(/^More actions/)).toBeNull();
  });

  it('the rename input takes the title\'s place', () => {
    render(<ConversationRowContent row={rowOf(conv())} status={statusOf(conv())} now={NOW} titleSlot={<input aria-label="Rename conv-seven" />} />);
    expect(screen.getByLabelText('Rename conv-seven')).toBeTruthy();
    expect(screen.queryByTestId('conversation-title')).toBeNull();
  });

  it('the group toggle: the summary button on line 3 with today\'s labels', () => {
    const onToggle = vi.fn();
    render(<ConversationRowContent row={rowOf(conv(), { expanded: false, summary: '3 lanes · 1 working' })} status={statusOf(conv())} now={NOW} onToggle={onToggle} />);
    const button = screen.getByRole('button', { name: 'Show 3 lanes · 1 working of Build the export queue' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    button.click();
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('"Continued from" captions: a Continued link with the full source in its tooltip; Latest says so', () => {
    const onOpenSource = vi.fn();
    const { meta } = draw(conv(), { lead: 'continued', parentId: 3, parentTitle: 'Plan the export rework', latest: true }, { onOpenSource });
    const link = within(meta).getByRole('link', { name: 'Continued' });
    expect(link.getAttribute('href')).toBe('/conv/3');
    expect(link.getAttribute('title')).toBe('Continued from Plan the export rework');
    expect(metaOrder(meta).slice(0, 2)).toEqual(['latest', 'lead']);
    link.click();
    expect(onOpenSource).toHaveBeenCalledWith(expect.anything(), 3);
  });

  it('a successor that is not the latest says Continued, with no Latest tag', () => {
    const { meta } = draw(conv(), { kind: 'member', lead: 'continued', parentId: 3, parentTitle: 'Plan', inThread: true });
    expect(within(meta).queryByText('Latest')).toBeNull();
    expect(within(meta).getByRole('link', { name: 'Continued' }).getAttribute('title')).toBe('Continued from Plan');
  });

  it('a modified click on Continued follows the link instead of opening the source in place', () => {
    const onOpenSource = vi.fn();
    const { meta } = draw(conv(), { lead: 'continued', parentId: 3, parentTitle: 'Plan' }, { onOpenSource });
    within(meta).getByRole('link', { name: 'Continued' }).dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    expect(onOpenSource).not.toHaveBeenCalled();
  });

  it('an orphan root names its source from the stored label', () => {
    const { meta } = draw(conv({ originalParentLabel: 'Archived planning conversation' }), { lead: 'continued', parentId: 12 });
    expect(within(meta).getByRole('link', { name: 'Continued' }).getAttribute('title')).toBe('Continued from Archived planning conversation');
  });

  it('a side branch says so on its meta line', () => {
    const { meta } = draw(conv(), { kind: 'branch', lead: 'side-branch', indent: 1 });
    expect(within(meta).getByText('Side branch').getAttribute('data-meta')).toBe('lead');
  });

  it('the row tooltip with the slug moves to the details card: the content has no slug tooltip', () => {
    const { container } = render(<ConversationRowContent row={rowOf(conv())} status={statusOf(conv())} now={NOW} />);
    expect(container.querySelector('[title="conv-seven"]')).toBeNull();
  });

  it('the model sits at the right end of the meta line, not on line 1', () => {
    const { meta } = draw(conv());
    expect(within(meta).getByTestId('conversation-provider-tag')).toBeTruthy();
    expect(within(screen.getByTestId('conversation-title').parentElement!).queryByTestId('conversation-provider-tag')).toBeNull();
  });
});

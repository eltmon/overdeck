/** PAN-4971 WI-1/WI-2: the viewer header's participant roster disclosure, and its header wiring. */
import type { JoinState, JoinView, PresenceParticipant, PresencePayload } from '@overdeck/contracts';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { admittedRoster, loginInitials, ParticipantAvatar, ParticipantRoster, ROSTER_STACK_MAX } from '../factory-roster';
import { SharedConversationView } from '../SharedConversationView';
import type { SharedJoin } from '../useSharedJoin';

// PAN-4971 WI-2: copied from SharedConversationView.test.tsx — rendering the real view needs these.
vi.mock('../../ChatMarkdown', () => ({
  ChatMarkdownSettingsProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  ChatMarkdown: ({ text }: { text: string }) => <div data-testid="chat-markdown">{text}</div>,
}));

vi.mock('../SharedTerminalView', () => ({
  SharedTerminalView: ({ watch }: { watch: (listener: () => void) => () => void }) => {
    useEffect(() => watch(() => undefined), [watch]);
    return <div data-testid="shared-terminal" />;
  },
}));

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey, estimateSize }: {
    count: number;
    getItemKey?: (index: number) => string;
    estimateSize?: (index: number) => number;
  }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({
      index,
      key: getItemKey?.(index) ?? index,
      start: index * 40,
      size: estimateSize?.(index) ?? 40,
    })),
    getTotalSize: () => count * 40,
    measure: vi.fn(),
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
    resizeItem: vi.fn(),
    elementsCache: new Map(),
    indexFromElement: vi.fn(() => -1),
  }),
}));

function participant(overrides: Partial<PresenceParticipant> & { githubId: number; login: string }): PresenceParticipant {
  return {
    avatarUrl: `https://avatars.githubusercontent.com/u/${overrides.githubId}`,
    state: 'admitted',
    contributor: false,
    isHost: false,
    ...overrides,
  };
}

const owner = participant({ githubId: 1, login: 'owner', isHost: true });
const alice = participant({ githubId: 2, login: 'alice' });
const bob = participant({ githubId: 3, login: 'bob', state: 'lobby' });

function presence(participants: readonly PresenceParticipant[], controllerGithubId = owner.githubId): PresencePayload {
  return { controllerGithubId, participants, streams: [] };
}

describe('admittedRoster (PAN-4971 WI-1)', () => {
  it('keeps only admitted participants, in presence order, with the controller flagged', () => {
    const entries = admittedRoster(presence([owner, alice, bob], alice.githubId));
    expect(entries).toEqual([
      { githubId: owner.githubId, login: 'owner', avatarUrl: owner.avatarUrl, isHost: true, isController: false },
      { githubId: alice.githubId, login: 'alice', avatarUrl: alice.avatarUrl, isHost: false, isController: true },
    ]);
  });
});

describe('loginInitials (PAN-4971 WI-1)', () => {
  it('upper-cases the first two alphanumeric characters', () => {
    expect(loginInitials('owner')).toBe('OW');
    expect(loginInitials('_bob_dev')).toBe('BO');
    expect(loginInitials('a')).toBe('A');
  });

  it('falls back to "?" when the login has no alphanumeric characters', () => {
    expect(loginInitials('___')).toBe('?');
    expect(loginInitials('')).toBe('?');
  });
});

describe('ParticipantAvatar (PAN-4971 WI-1)', () => {
  it('renders the initials once the avatar image fails to load', () => {
    const { container } = render(<ParticipantAvatar login="owner" avatarUrl={owner.avatarUrl} />);
    expect(screen.queryByTestId('roster-initials')).toBeNull();
    const img = container.querySelector('img');
    expect(img).toBeTruthy();
    fireEvent.error(img as HTMLImageElement);
    const initials = screen.getByTestId('roster-initials');
    expect(initials.textContent).toBe('OW');
    expect(initials).toHaveAttribute('aria-hidden', 'true');
  });
});

describe('ParticipantRoster (PAN-4971 WI-1)', () => {
  it('roster applies the configured behavior', () => {
    const { rerender } = render(<ParticipantRoster presence={presence([owner, alice, bob])} />);
    const trigger = screen.getByTestId('participant-roster-trigger');
    expect(trigger).toHaveAttribute('aria-label', 'Show everyone in the room (2)');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: 'People in the room' })).toBeTruthy();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    const list = screen.getByRole('list', { name: 'Participants' });
    expect(list).toHaveAttribute('tabindex', '0');

    const ownerRow = screen.getByText('@owner').closest('li');
    expect(ownerRow?.textContent).toContain('host');
    expect(ownerRow?.textContent).toContain('controller');
    const aliceRow = screen.getByText('@alice').closest('li');
    expect(aliceRow?.textContent).not.toContain('controller');
    expect(screen.queryByText('@bob')).toBeNull();

    // AC-2: the controller marker moves when controllerGithubId changes.
    rerender(<ParticipantRoster presence={presence([owner, alice, bob], alice.githubId)} />);
    expect(screen.getByText('@owner').closest('li')?.textContent).not.toContain('controller');
    expect(screen.getByText('@alice').closest('li')?.textContent).toContain('controller');

    // AC-2: removing alice leaves only owner, and the trigger count updates.
    rerender(<ParticipantRoster presence={presence([owner, bob], owner.githubId)} />);
    expect(screen.queryByText('@alice')).toBeNull();
    expect(screen.getByText('@owner')).toBeTruthy();
    expect(trigger).toHaveAttribute('aria-label', 'Show everyone in the room (1)');

    // AC-3: Escape closes the dialog and restores focus to the trigger (a real click focuses the
    // button; fireEvent.click does not, so focus it explicitly to match that).
    trigger.focus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'People in the room' })).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(document.activeElement).toBe(trigger);

    // AC-3: a pointerdown outside the trigger and panel also closes it.
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: 'People in the room' })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('dialog', { name: 'People in the room' })).toBeNull();
  });

  it('closes without stealing focus when Escape fires outside the roster', () => {
    render(
      <>
        <ParticipantRoster presence={presence([owner, alice])} />
        <button type="button">Leave</button>
      </>,
    );
    const trigger = screen.getByTestId('participant-roster-trigger');
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: 'People in the room' })).toBeTruthy();

    const leave = screen.getByRole('button', { name: 'Leave' });
    leave.focus();
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('dialog', { name: 'People in the room' })).toBeNull();
    expect(document.activeElement).toBe(leave);
  });

  it('stacks at most ROSTER_STACK_MAX avatars and shows a +N chip for the rest', () => {
    const many = Array.from({ length: 7 }, (_, index) => participant({ githubId: index + 1, login: `person${index + 1}` }));
    render(<ParticipantRoster presence={presence(many, many[0]!.githubId)} />);
    const trigger = screen.getByTestId('participant-roster-trigger');
    expect(trigger.querySelectorAll('img')).toHaveLength(ROSTER_STACK_MAX);
    expect(screen.getByText('+3')).toBeTruthy();
    expect(trigger).toHaveAttribute('aria-label', 'Show everyone in the room (7)');
  });
});

// PAN-4971 WI-2: SharedConversationView's header wiring (shape copied from SharedConversationView.test.tsx).
const CODE = 'BCDFGHJK';

function view(state: JoinState): JoinView {
  return { shortCode: CODE, joinUrl: `https://share.overdeck.ai/s/${CODE}`, state, contributor: false, login: 'alice', closeCode: null, error: null };
}

function props(overrides: Partial<SharedJoin> = {}): SharedJoin & { code: string } {
  return {
    code: CODE,
    phase: 'live',
    view: null,
    apiError: null,
    peerPhase: 'waiting',
    messages: [],
    hasHistory: false,
    presence: null,
    notices: [],
    drafts: [],
    myDraft: '',
    setMyDraft: vi.fn(),
    submitPrompt: vi.fn(),
    submitStatus: null,
    prompts: [],
    draftSentNotice: false,
    selfGithubId: null,
    isController: false,
    sendCommand: vi.fn(async () => undefined),
    sendControllerPrompt: vi.fn(async () => 1),
    join: vi.fn(),
    leave: vi.fn(),
    reconnect: vi.fn(),
    watchTerminal: vi.fn(() => vi.fn()),
    ...overrides,
  };
}

function live(state: JoinState, overrides: Partial<SharedJoin> = {}) {
  return props({ view: view(state), ...overrides });
}

describe('SharedConversationView header roster (PAN-4971 WI-2)', () => {
  it('roster preserves state on refusal or retry', () => {
    // A repeated, structurally identical presence keeps the open dialog and its rows; no command is sent.
    const admittedProps = live('admitted', { presence: presence([owner, alice]) });
    const { rerender } = render(<SharedConversationView {...admittedProps} />);
    const trigger = screen.getByTestId('participant-roster-trigger');
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'People in the room' });
    expect(within(dialog).getByText('@owner')).toBeTruthy();
    expect(within(dialog).getByText('@alice')).toBeTruthy();

    rerender(<SharedConversationView {...live('admitted', { presence: presence([owner, alice]) })} />);
    const reopenedDialog = screen.getByRole('dialog', { name: 'People in the room' });
    expect(within(reopenedDialog).getByText('@owner')).toBeTruthy();
    expect(within(reopenedDialog).getByText('@alice')).toBeTruthy();
    expect(admittedProps.sendCommand).toHaveBeenCalledTimes(0);

    // Null presence while admitted renders no trigger; the header still shows the share code and Leave.
    rerender(<SharedConversationView {...live('admitted', { presence: null })} />);
    expect(screen.queryByTestId('participant-roster-trigger')).toBeNull();
    expect(screen.getByText('BCDF-GHJK')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Leave' })).toBeTruthy();

    // The lobby state renders no trigger, even with non-null presence.
    rerender(<SharedConversationView {...live('lobby', { presence: presence([owner, alice]) })} />);
    expect(screen.queryByTestId('participant-roster-trigger')).toBeNull();

    // The kicked state renders no trigger.
    rerender(<SharedConversationView {...live('kicked', { presence: presence([owner, alice]) })} />);
    expect(screen.queryByTestId('participant-roster-trigger')).toBeNull();
  });

  it('shows 0 watching and a trigger for an empty room', () => {
    render(<SharedConversationView {...live('admitted', { presence: presence([owner]) })} />);
    expect(screen.getByText('0 watching')).toBeTruthy();
    expect(screen.getByTestId('participant-roster-trigger')).toHaveAttribute('aria-label', 'Show everyone in the room (1)');
  });

  it('still renders the trigger while host-disconnected', () => {
    render(<SharedConversationView {...live('host-disconnected', { presence: presence([owner, alice]), hasHistory: true })} />);
    expect(screen.getByTestId('participant-roster-trigger')).toBeTruthy();
  });
});

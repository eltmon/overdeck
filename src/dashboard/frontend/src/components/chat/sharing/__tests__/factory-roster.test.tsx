/** PAN-4971 WI-1: the viewer header's participant roster disclosure. */
import type { PresenceParticipant, PresencePayload } from '@overdeck/contracts';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { admittedRoster, loginInitials, ParticipantAvatar, ParticipantRoster, ROSTER_STACK_MAX } from '../factory-roster';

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

    // AC-3: Escape closes the dialog and restores focus to the trigger.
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

  it('stacks at most ROSTER_STACK_MAX avatars and shows a +N chip for the rest', () => {
    const many = Array.from({ length: 7 }, (_, index) => participant({ githubId: index + 1, login: `person${index + 1}` }));
    render(<ParticipantRoster presence={presence(many, many[0]!.githubId)} />);
    const trigger = screen.getByTestId('participant-roster-trigger');
    expect(trigger.querySelectorAll('img')).toHaveLength(ROSTER_STACK_MAX);
    expect(screen.getByText('+3')).toBeTruthy();
    expect(trigger).toHaveAttribute('aria-label', 'Show everyone in the room (7)');
  });
});

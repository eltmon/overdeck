/**
 * PAN-4971 WI-3 harness: renders the real `SharedConversationView` admitted header with the real
 * `ParticipantRoster` (`factory-roster.tsx`), the real CSS and the real theme tokens from index.css.
 * The spec loads it at `/roster-harness?theme=<ledger|broadsheet>&mode=<light|dark>&scene=<full|empty>`.
 * `peerPhase: 'connecting'` and `hasHistory: false` keep the admitted screen on "Connecting to the
 * host…" (no `MessagesTimeline`, no network), so the harness only needs the header. Every avatar that
 * should load uses a `data:image/svg+xml` URL; one scene-`full` avatar points at an unreachable port
 * so its row falls back to initials.
 */
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { PresenceParticipant, PresencePayload } from '@overdeck/contracts';

import '../../../src/dashboard/frontend/src/index.css';
import { SharedConversationView } from '../../../src/dashboard/frontend/src/components/chat/sharing/SharedConversationView';
import type { SharedJoin } from '../../../src/dashboard/frontend/src/components/chat/sharing/useSharedJoin';

export const CODE = 'BCDFGHJK';
/** The 39-character login the fixture names controller, long enough to force truncation. */
export const LONG_LOGIN = 'abcdefghijklmnopqrstuvwxyz0123456789abc';
export const MISSING_AVATAR_URL = 'http://127.0.0.1:9/missing.png';
export const STREAM_LABEL = 'Investigate the flaky retry test that intermittently fails in CI under heavy load on slow machines and spot instances today'.slice(0, 120);

export type Scene = 'full' | 'empty';

function avatarSvg(fill: string): string {
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20'><rect width='20' height='20' fill='${fill}'/></svg>`)}`;
}

function participant(githubId: number, login: string, overrides: Partial<PresenceParticipant> = {}): PresenceParticipant {
  return {
    githubId,
    login,
    avatarUrl: avatarSvg('#7c6f64'),
    state: 'admitted',
    contributor: false,
    isHost: false,
    ...overrides,
  };
}

const owner = participant(1, 'owner', { isHost: true });
const controller = participant(2, LONG_LOGIN);
const brokenAvatar = participant(3, 'broken-avatar', { avatarUrl: MISSING_AVATAR_URL });
const viewers = Array.from({ length: 17 }, (_, index) => participant(4 + index, `viewer-${String(index + 1).padStart(2, '0')}`));
const waitingBob = participant(21, 'waiting-bob', { state: 'lobby' });

/** Scene `full`: 20 admitted (host, the 39-char controller, a broken avatar, 17 viewers) plus one lobby participant. */
export const FULL_PRESENCE: PresencePayload = {
  controllerGithubId: controller.githubId,
  participants: [owner, controller, brokenAvatar, ...viewers, waitingBob],
  streams: [{ streamId: 'conv-a', label: STREAM_LABEL, kind: 'conversation' }],
};

/** Scene `empty`: the host only. */
export const EMPTY_PRESENCE: PresencePayload = {
  controllerGithubId: owner.githubId,
  participants: [owner],
  streams: [{ streamId: 'conv-a', label: 'Fix the flaky test', kind: 'conversation' }],
};

function joinFor(scene: Scene): SharedJoin & { code: string } {
  return {
    code: CODE,
    phase: 'live',
    view: { shortCode: CODE, joinUrl: `https://share.overdeck.ai/s/${CODE}`, state: 'admitted', contributor: false, login: 'alice', closeCode: null, error: null },
    apiError: null,
    peerPhase: 'connecting',
    messages: [],
    hasHistory: false,
    presence: scene === 'full' ? FULL_PRESENCE : EMPTY_PRESENCE,
    notices: [],
    drafts: [],
    myDraft: '',
    setMyDraft: () => undefined,
    submitPrompt: () => undefined,
    submitStatus: null,
    draftSentNotice: false,
    selfGithubId: null,
    isController: false,
    sendCommand: async () => undefined,
    sendControllerPrompt: async () => 0,
    join: () => undefined,
    leave: () => undefined,
    reconnect: () => undefined,
    watchTerminal: () => () => undefined,
  };
}

function mount(): void {
  const params = new URLSearchParams(window.location.search);
  const scene = (params.get('scene') ?? 'full') as Scene;
  document.documentElement.dataset.theme = params.get('theme') ?? 'broadsheet';
  document.documentElement.classList.toggle('dark', params.get('mode') === 'dark');

  createRoot(document.getElementById('root')!).render(h(SharedConversationView, joinFor(scene)));
}

if (typeof document !== 'undefined' && document.getElementById('root')) mount();

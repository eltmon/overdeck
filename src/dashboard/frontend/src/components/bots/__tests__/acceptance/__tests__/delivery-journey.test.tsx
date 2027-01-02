/** PAN-8185 WI-4: from a fresh profile to a job that a person follows from the desktop to the phone, and links that open nothing for anybody else. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../lib/wsTransport', async (original) => ({ ...(await original<object>()), dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));
vi.mock('../../../../EventRouter', () => ({ EventRouter: () => null }));
vi.mock('../../../../mobile/NetworkLine', () => ({ NetworkLine: () => null }));
vi.mock('../../../../NewBuildBanner', () => ({ NewBuildBanner: () => null }));
vi.mock('../../../../push/TurnOnNotificationsButton', () => ({ TurnOnNotificationsButton: () => null, pushSupport: () => ({ ok: false }) }));
vi.mock('../../../../mobile/browser/MobileBrowserFloat', () => ({ MobileBrowserFloat: () => null }));
vi.mock('../../../../../lib/notificationPause', async (original) => ({ ...(await original<object>()), useNotificationPauseSync: () => {} }));
vi.mock('../../../../../lib/toApprove', async (original) => {
  const real = await original<typeof import('../../../../../lib/toApprove')>();
  return { ...real, useToApprove: () => ({ feed: real.EMPTY_TO_APPROVE, loaded: true }) };
});

import recorded from '../../../../../../../../../tests/integration/managed-bots/delivery-evidence.json';
import { type LiveEvidence, type ManagedBotEvidence, matrixManagedBotDelivery } from '../../../../../../../../../tests/integration/managed-bots/delivery-matrix.js';
import { LIVE_CHECKS, MANAGED_BOT_CAPABILITIES } from '../../../../../../../../../tests/integration/managed-bots/delivery-matrix-rows.js';
import { pendingItemFromManagedBot, toNotification } from '../../../../../../../../lib/push/classify.js';
import { useConnectionState } from '../../../../../lib/connectionState';
import { useChatDrafts } from '../../../surfaces-drafts';
import { JOURNEY_AT, JourneyManagedBotDelivery, ManagedBotJourney, PRIVATE_WORDS } from '../delivery-journey';

let journey: ManagedBotJourney;
const open = (device: 'desk' | 'phone', at: string) => {
  cleanup();
  render(<JourneyManagedBotDelivery device={device} at={at} />);
};
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const address = () => `${window.location.pathname}${window.location.search}`;
/** All that a person could read, hear or copy from the page. */
const shown = () => document.documentElement.outerHTML;

beforeEach(() => {
  journey = new ManagedBotJourney();
  useChatDrafts.setState({ drafts: {} });
  useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false, hasSnapshot: true, liveSnapshot: true });
  vi.stubGlobal('fetch', vi.fn(journey.fetch));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

/** A person who made the bot from its job. */
async function makeBot(): Promise<void> {
  open('desk', '/bots?view=library&job=ci-doctor');
  await press('Make the bot');
  await waitFor(() => expect(address()).toBe('/bots?bot=mb_doctor&chat=home'));
}

describe('journey.ac1', () => {
  it('shows a fresh profile what it would get before there is a bot or an account', async () => {
    open('desk', '/bots?view=library');
    await press('Look at it: CI Doctor');
    const found = within(await screen.findByRole('list', { name: 'Found now' }));
    expect(found.getByText('Failed: test at commit 4f1c2ab.')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'What it reads' })).getByText(/is not connected for site/)).toBeInTheDocument();
    expect(screen.getByTestId('bot-job-facts')).toHaveTextContent('It gets no account, no tool and no right to approve.');
    expect(journey.changes).toEqual([]);
    // Nothing left Overdeck for it, and no sign-in was asked for.
    expect(journey.asked.filter((path) => /sign-in|oauth|connect|messengers/.test(path))).toEqual([]);

    await press('Make the bot');
    await waitFor(() => expect(address()).toBe('/bots?bot=mb_doctor&chat=home'));
    expect(journey.changes.map(({ path }) => path)).toEqual(['/api/managed-bots/library/ci-doctor/create']);
  });

  it('opens the same job on the phone, with its question still open, and one answer ends it on both', async () => {
    await makeBot();
    journey.startJob();
    open('desk', `/bots${journey.addresses.job}`);
    const onDesk = await screen.findByTestId('bot-job');
    expect(await within(onDesk).findByRole('button', { name: /^This one/ })).toBeInTheDocument();

    // The phone is another browser. It begins at its Home and has only what Overdeck tells it.
    localStorage.clear();
    sessionStorage.clear();
    open('phone', '/m?tab=home');
    await press(/^Bots/);
    await press(/^CI Doctor/);
    fireEvent.click(within(await screen.findByRole('navigation', { name: 'Pages of CI Doctor' })).getByRole('button', { name: 'Work' }));
    await press(/^Repair the calendar/);
    expect(address()).toBe(`/m/bots${journey.addresses.job}`);
    const onPhone = await screen.findByTestId('bot-job');
    expect(await within(onPhone).findByRole('link', { name: 'Open the worker calendar-tests' })).toBeInTheDocument();
    expect((await within(onPhone).findAllByText(/Which release gets the repair\?/)).length).toBeGreaterThan(0);
    expect(journey.changes).toHaveLength(1);
    fireEvent.click(within(onPhone).getByRole('button', { name: /^This one/ }));
    await waitFor(() => expect(journey.changes.at(-1)).toEqual({ path: '/api/questions/q-release/answer', body: { answer: 'This one' } }));

    open('desk', `/bots${journey.addresses.job}`);
    const again = await screen.findByTestId('bot-job');
    expect(await within(again).findByText(/^at work/)).toBeInTheDocument();
    expect(within(again).queryByRole('button', { name: /^This one/ })).toBeNull();
    expect(journey.changes).toHaveLength(2);
  });

  it('leads from a notification to the exact step, and the notification itself says nothing private', async () => {
    await makeBot();
    journey.startJob();
    const notification = toNotification(pendingItemFromManagedBot({ id: 'mbe_reply', what: 'step', sinceMs: Date.parse(JOURNEY_AT) }), { includePreview: true, now: JOURNEY_AT });
    for (const word of PRIVATE_WORDS) expect(JSON.stringify(notification)).not.toContain(word);
    open('phone', notification.url);
    expect(await screen.findByTestId('managed-bot-step')).toHaveTextContent('Three checks failed at night');
    expect(document.activeElement).toHaveAttribute('data-step', 'mbe_reply');
  });
});

describe('journey.ac2', () => {
  const links = Object.entries(new ManagedBotJourney().addresses);

  it.each(links)('shows the operator what the link to the %s is about', async (_what, link) => {
    await makeBot();
    journey.startJob();
    open('phone', `/m/bots${link}`);
    await waitFor(() => expect(PRIVATE_WORDS.some((word) => document.querySelector('main')?.textContent?.includes(word))).toBe(true));
  });

  it.each(links.flatMap(([what, link]) => (['teammate', 'unpaired-phone'] as const).flatMap((viewer) => (['desk', 'phone'] as const).map((device) => ({ what, link, viewer, device })))))(
    'shows nothing of the $what to a $viewer at the $device',
    async ({ link, viewer, device }) => {
      await makeBot();
      journey.startJob();
      journey.viewer = viewer;
      const before = journey.changes.length;
      journey.asked.length = 0;
      open(device, `${device === 'desk' ? '/bots' : '/m/bots'}${link}`);
      await waitFor(() => expect(journey.asked.length).toBeGreaterThan(0));
      await waitFor(() => expect(screen.queryAllByText(/^(Loading|Looking)/)).toEqual([]));
      for (const word of PRIVATE_WORDS) expect(shown()).not.toContain(word);
      expect(journey.changes).toHaveLength(before);
    },
  );

  it('says that an expired step waited too long, and not what it would have done', async () => {
    await makeBot();
    journey.startJob();
    journey.letStepExpire();
    open('phone', `/m/bots${journey.addresses.step}`);
    expect(await screen.findByTestId('managed-bot-step-outcome')).toHaveTextContent('This step does not wait for you any more.');
    expect(screen.getByTestId('managed-bot-step-outcome')).toHaveTextContent('waited too long');
    expect(shown()).not.toContain('Three checks failed at night');
    expect(screen.queryByRole('button', { name: /^Approve once/ })).toBeNull();
  });

  describe('the checks on real devices', () => {
    const seen = (check: string, over: Partial<LiveEvidence> = {}): LiveEvidence => ({ check, capabilities: MANAGED_BOT_CAPABILITIES.filter(({ live }) => live.includes(check)).map(({ key }) => key), result: 'passed', host: 'iOS 26.2, a test phone', at: JOURNEY_AT, operations: ['received one notification', 'opened its step'], evidence: 'docs/managed-bots/evidence/made-up.png', ownerAgreed: true, ...over });
    const matrixWith = (live: readonly LiveEvidence[]) => {
      // Every test passed, so that only the live checks decide.
      const evidence: ManagedBotEvidence = { ...recorded, live, fixtures: Object.fromEntries(MANAGED_BOT_CAPABILITIES.flatMap(({ proofs }) => proofs).map((path) => [path, { passed: 1, failed: 0 }])) };
      const matrix = matrixManagedBotDelivery({ evidence, hasProof: () => true, hasPage: () => true, product: { agents: [], catalogs: { jobs: [], specialists: [], channels: [], imports: [], apps: [] }, supports: () => true } });
      return { matrix, standing: (key: string) => matrix.rows.find((row) => row.key === key)!.standing };
    };

    it('keeps the rows of notifications, phones and Messages unverified while nobody has tried them', () => {
      const { matrix, standing } = matrixWith(recorded.live);
      const open = matrix.open.map(({ check }) => check);
      for (const [key, check] of [['surfaces.notify', 'push'], ['surfaces.phone', 'iphone'], ['surfaces.phone', 'android'], ['channel.imessage', 'messages']] as const) {
        if (recorded.live.some((entry: { check: string }) => entry.check === check)) continue;
        expect(open).toContain(check);
        expect(standing(key)).toBe('fixture-only');
      }
    });

    it('verifies exactly the row whose device was tried', () => {
      const { standing } = matrixWith([seen('push')]);
      expect(standing('surfaces.notify')).toBe('live-verified');
      expect(standing('surfaces.phone')).toBe('fixture-only');
      expect(standing('channel.imessage')).toBe('fixture-only');
      // A phone of one kind says nothing about the other kind.
      expect(matrixWith([seen('iphone')]).standing('surfaces.phone')).toBe('fixture-only');
    });

    it.each(['push', 'messages', 'iphone', 'android'])('counts no check of %s that its owner did not agree to', (check) => {
      expect(LIVE_CHECKS[check]).toMatch(/agreed/);
      const { matrix } = matrixWith([seen(check, { ownerAgreed: undefined })]);
      expect(matrix.problems.filter(({ code }) => code === 'bad-live-evidence')).toMatchObject([{ about: check, says: expect.stringContaining('agreed') }]);
      expect(matrix.open.map((entry) => entry.check)).toContain(check);
    });
  });
});

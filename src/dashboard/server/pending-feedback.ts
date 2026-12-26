/**
 * Pending feedback recovery for dashboard restarts (PAN-585).
 *
 * Feedback files are persistent, but tmux delivery is not. When the dashboard
 * dies after writing feedback and before messageAgent() completes, startup
 * replays the queued delivery so the work agent is notified.
 *
 * PAN-3917 FR-6: whether a queued delivery is still worth replaying is derived
 * from the issue's live state — a review complaint matters while the PR still
 * asks for changes, a test complaint while its checks are still red.
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { messageAgent, getAgentState as getAgentStateImpl, type AgentState } from '../../lib/agents.js';
import type { DerivedIssueState } from '@overdeck/contracts';
import { getIssueStateForDecision } from './services/issue-state-for-decision.js';
import { getOverdeckHome } from '../../lib/paths.js';
import { emitActivityEntry } from '../../lib/activity-logger.js';

const PENDING_FEEDBACK_FILE = join(getOverdeckHome(), 'pending-feedback-deliveries.json');
const STALE_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

type FeedbackKind = 'review-blocked' | 'review-failed' | 'test-failed';

export interface PendingFeedbackDelivery {
  issueId: string;
  agentId: string;
  kind: FeedbackKind;
  filePath: string;
  message: string;
  createdAt: string;
}

interface PendingFeedbackStore {
  deliveries: PendingFeedbackDelivery[];
}

async function readStore(filePath: string): Promise<PendingFeedbackStore> {
  if (!existsSync(filePath)) {
    return { deliveries: [] };
  }

  try {
    const raw = await readFile(filePath, 'utf-8');
    if (!raw.trim()) return { deliveries: [] };
    const parsed = JSON.parse(raw) as PendingFeedbackStore;
    return { deliveries: Array.isArray(parsed.deliveries) ? parsed.deliveries : [] };
  } catch {
    return { deliveries: [] };
  }
}

async function writeStore(filePath: string, store: PendingFeedbackStore): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(store, null, 2), 'utf-8');
}

function isDeliveryStillRelevant(
  delivery: PendingFeedbackDelivery,
  derived: DerivedIssueState | null | undefined,
): boolean {
  switch (delivery.kind) {
    case 'review-blocked':
    case 'review-failed':
      return derived?.state === 'changes-requested';
    case 'test-failed':
      return derived?.pr?.checks === 'red';
    default:
      return false;
  }
}

export async function enqueuePendingFeedbackDelivery(
  delivery: PendingFeedbackDelivery,
  options?: { filePath?: string }
): Promise<void> {
  const filePath = options?.filePath ?? PENDING_FEEDBACK_FILE;
  const store = await readStore(filePath);
  store.deliveries = store.deliveries.filter(
    (existing) => !(existing.issueId === delivery.issueId && existing.kind === delivery.kind)
  );
  store.deliveries.push(delivery);
  await writeStore(filePath, store);
}

export async function markPendingFeedbackDelivered(
  issueId: string,
  kind: FeedbackKind,
  options?: { filePath?: string }
): Promise<void> {
  const filePath = options?.filePath ?? PENDING_FEEDBACK_FILE;
  const store = await readStore(filePath);
  const next = store.deliveries.filter(
    (delivery) => !(delivery.issueId === issueId && delivery.kind === kind)
  );

  if (next.length === store.deliveries.length) return;

  if (next.length === 0) {
    if (existsSync(filePath)) {
      await unlink(filePath).catch(() => {});
    }
    return;
  }

  await writeStore(filePath, { deliveries: next });
}

export async function processPendingFeedbackDeliveries(options?: {
  filePath?: string;
  staleThresholdMs?: number;
  now?: number;
  _deliver?: (agentId: string, message: string) => Promise<void>;
  _getAgentState?: (agentId: string) => Promise<AgentState | null>;
  _getState?: (issueId: string) => Promise<DerivedIssueState | null>;
}): Promise<void> {
  const filePath = options?.filePath ?? PENDING_FEEDBACK_FILE;
  const staleThresholdMs = options?.staleThresholdMs ?? STALE_THRESHOLD_MS;
  const now = options?.now ?? Date.now();
  const deliver = options?._deliver ?? messageAgent;
  const getAgentState = options?._getAgentState ?? (async (agentId: string) => getAgentStateImpl(agentId));
  const getState = options?._getState
    ?? ((issueId: string) => getIssueStateForDecision(issueId).catch(() => null));

  if (!existsSync(filePath)) return;

  const store = await readStore(filePath);
  if (store.deliveries.length === 0) {
    await unlink(filePath).catch(() => {});
    return;
  }

  const remaining: PendingFeedbackDelivery[] = [];

  for (const delivery of store.deliveries) {
    const createdAt = Date.parse(delivery.createdAt);
    if (Number.isFinite(createdAt) && now - createdAt > staleThresholdMs) {
      continue;
    }

    // A forge blip is not an answer: an unreadable state keeps the delivery
    // queued, the same way an agent that is not up yet does.
    const derived = await getState(delivery.issueId);
    if (derived === null || derived.prUnknown) {
      remaining.push(delivery);
      continue;
    }
    if (!isDeliveryStillRelevant(delivery, derived)) {
      continue;
    }

    const agentState = await getAgentState(delivery.agentId);
    if (!agentState) {
      remaining.push(delivery);
      continue;
    }

    try {
      await deliver(delivery.agentId, delivery.message);
      emitActivityEntry({
        source: 'dashboard',
        level: 'warn',
        audience: 'timeline',
        message: `${delivery.issueId} — replayed missed ${delivery.kind} feedback after restart`,
        issueId: delivery.issueId,
        details: delivery.filePath,
      });
    } catch {
      remaining.push(delivery);
    }
  }

  if (remaining.length === 0) {
    await unlink(filePath).catch(() => {});
    return;
  }

  await writeStore(filePath, { deliveries: remaining });
}

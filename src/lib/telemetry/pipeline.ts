import type {
  Harness,
  PipelineStageChangedProperties,
  TelemetryModelFamily,
} from '@overdeck/contracts';
import { readKnownPipelineMembership } from '../cloister/issue-state-index.js';
import {
  readPipelineTelemetryAgentState,
  type PipelineTelemetryAgentState,
} from './pipeline-agent-reader.js';
import {
  getAnalyticsClientTypeForProcess,
  getAnalyticsService,
  isTelemetryOn,
  trackAnalyticsTask,
} from './service.js';
const HARNESSES = new Set<Harness>(['claude-code', 'pi', 'ohmypi', 'codex', 'acp', 'kimi-code', 'opencode', 'muse', 'prime-agent', 'grok', 'antigravity']);

export interface PipelineTelemetryContext {
  harness: Harness;
  model: TelemetryModelFamily;
}

export function toTelemetryModelFamily(model: string): TelemetryModelFamily {
  const normalized = model.toLowerCase();
  if (normalized.includes('claude')) return 'claude';
  if (normalized.includes('gpt') || /^o\d/.test(normalized)) return 'gpt';
  if (normalized.includes('gemini')) return 'gemini';
  if (normalized.includes('kimi')) return 'kimi';
  if (normalized.includes('minimax')) return 'minimax';
  if (normalized.includes('glm')) return 'glm';
  if (normalized.includes('mimo')) return 'mimo';
  return 'other';
}

/**
 * Harness and model come from the state file of the issue's work agent, and only
 * after the dashboard confirmed that the issue is in the pipeline, so a leftover
 * file cannot supply them. PAN-7462: the dashboard answers from what it holds; a
 * report never causes a request to a tracker or a forge. What is not known is not
 * reported. With telemetry off, nothing is read.
 */
export async function resolvePipelineTelemetryContext(
  issueId: string,
  readAgent: (agentId: string) => PipelineTelemetryAgentState | null = readPipelineTelemetryAgentState,
  isOn: () => boolean = isTelemetryOn,
  readMembership: (issueId: string) => Promise<boolean | null> = readKnownPipelineMembership,
): Promise<PipelineTelemetryContext | null> {
  if (!isOn() || await readMembership(issueId) !== true) return null;
  const state = readAgent(`agent-${issueId.toLowerCase()}`);
  if (
    !state?.harness ||
    !HARNESSES.has(state.harness) ||
    typeof state.model !== 'string' ||
    state.model.trim().length === 0
  ) return null;
  return {
    harness: state.harness,
    model: toTelemetryModelFamily(state.model),
  };
}

export function capturePipelineStage(
  stage: PipelineStageChangedProperties['stage'],
  context: PipelineTelemetryContext | null,
  analytics: {
    capture: (
      event: 'pipeline_stage_changed',
      properties: PipelineStageChangedProperties,
    ) => void;
  } = getAnalyticsService(getAnalyticsClientTypeForProcess()),
): void {
  if (!context) return;
  try {
    analytics.capture('pipeline_stage_changed', { stage, ...context });
  } catch {
    // Telemetry must never affect a pipeline transition.
  }
}

export function capturePipelineStageForIssue(
  issueId: string,
  stage: PipelineStageChangedProperties['stage'],
): Promise<void> {
  return trackAnalyticsTask((async () => {
    try {
      capturePipelineStage(stage, await resolvePipelineTelemetryContext(issueId));
    } catch {
      // Membership and agent context are best-effort and must not affect the transition.
    }
  })());
}

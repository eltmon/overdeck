import { describe, expect, it, vi } from 'vitest';
import {
  capturePipelineStage,
  resolvePipelineTelemetryContext,
  toTelemetryModelFamily,
  type PipelineTelemetryContext,
} from '../../../../src/lib/telemetry/pipeline.js';

const postHogConstructorMock = vi.hoisted(() => vi.fn(function PostHogMock() {
  return {
    capture: vi.fn(),
    shutdown: vi.fn(),
  };
}));

vi.mock('posthog-node', () => ({ PostHog: postHogConstructorMock }));

const context: PipelineTelemetryContext = {
  harness: 'claude-code',
  model: 'claude',
};

describe('pipeline telemetry events', () => {
  it('captures each funnel transition with enum-only properties', () => {
    const capture = vi.fn();

    capturePipelineStage('work_done', context, { capture });
    capturePipelineStage('review_passed', context, { capture });
    capturePipelineStage('verification_passed', context, { capture });
    capturePipelineStage('merged', context, { capture });
    capturePipelineStage('closed_out', context, { capture });

    expect(capture.mock.calls).toEqual([
      ['pipeline_stage_changed', { stage: 'work_done', ...context }],
      ['pipeline_stage_changed', { stage: 'review_passed', ...context }],
      ['pipeline_stage_changed', { stage: 'verification_passed', ...context }],
      ['pipeline_stage_changed', { stage: 'merged', ...context }],
      ['pipeline_stage_changed', { stage: 'closed_out', ...context }],
    ]);
    for (const [, properties] of capture.mock.calls) {
      expect(Object.keys(properties)).toEqual(['stage', 'harness', 'model']);
      expect(JSON.stringify(properties)).not.toContain('PAN-');
      expect(JSON.stringify(properties)).not.toContain('/');
    }
  });

  it('resolves harness and model family from the work agent only', async () => {
    const readAgent = vi.fn(() => ({
      harness: 'codex',
      model: 'gpt-5.6-sol',
    }) as never);

    await expect(resolvePipelineTelemetryContext(
      'PAN-2599',
      readAgent,
      () => true,
      async () => true,
    )).resolves.toEqual({
      harness: 'codex',
      model: 'gpt',
    });
    expect(readAgent).toHaveBeenCalledWith('agent-pan-2599');
  });

  it('reports nothing for an issue without a work agent', async () => {
    await expect(resolvePipelineTelemetryContext('PAN-2599', () => null, () => true, async () => true)).resolves.toBeNull();
  });

  // The promise of docs/TELEMETRY.md.
  it.each([['is finished', false], ['is not known to the dashboard', null]])('does not read the leftover state file of an issue that %s', async (_, inPipeline) => {
    const readAgent = vi.fn(() => ({ harness: 'claude-code', model: 'claude-opus-5-6' }) as const);
    await expect(resolvePipelineTelemetryContext('PAN-2599', readAgent, () => true, async () => inPipeline)).resolves.toBeNull();
    expect(readAgent).not.toHaveBeenCalled();
  });

  it('reads nothing, not even the state file, with telemetry off', async () => {
    const readMembership = vi.fn(async () => true);
    const readAgent = vi.fn(() => ({ harness: 'claude-code', model: 'claude-opus-5-6' }) as const);
    await expect(resolvePipelineTelemetryContext('PAN-2599', readAgent, () => false, readMembership)).resolves.toBeNull();
    expect(readAgent).not.toHaveBeenCalled();
    expect(readMembership).not.toHaveBeenCalled();
  });

  // PAN-7462: it gathered the pipeline lists of the whole project, about 30 requests for each report.
  it('sends each stage with harness and model, loads nothing that asks a tracker or a forge, and sends no request', async () => {
    const asked = vi.fn();
    const capture = vi.fn();
    vi.doMock('../../../../src/lib/pipeline-membership-gather.js', () => { asked('gather'); return {}; });
    vi.doMock('../../../../src/lib/github-quota/run-gh.js', () => ({ runGh: asked }));
    vi.doMock('../../../../src/lib/telemetry/service.js', () => ({
      isTelemetryOn: () => true, getAnalyticsClientTypeForProcess: () => 'server', getAnalyticsService: () => ({ capture }), trackAnalyticsTask: (task: Promise<unknown>) => task,
    }));
    vi.stubGlobal('fetch', asked);
    try {
      vi.resetModules();
      const { registerPipelineTelemetryAgentReader } = await import('../../../../src/lib/telemetry/pipeline-agent-reader.js');
      const pipeline = await import('../../../../src/lib/telemetry/pipeline.js');
      const { setPipelineMembershipReader } = await import('../../../../src/lib/cloister/issue-state-index.js');
      // PAN-2598 is finished, and its state file was left behind. PAN-1 has no work agent.
      setPipelineMembershipReader((issueId) => ({ 'PAN-2599': true, 'PAN-2598': false, 'PAN-1': true })[issueId] ?? null);
      registerPipelineTelemetryAgentReader((agentId) => (agentId !== 'agent-pan-1' ? { harness: 'claude-code', model: 'claude-opus-5-6' } : null));
      for (const stage of ['verification_passed', 'merged', 'closed_out'] as const) await pipeline.capturePipelineStageForIssue('PAN-2599', stage);
      for (const issueId of ['PAN-2598', 'PAN-1', 'PAN-2']) await pipeline.capturePipelineStageForIssue(issueId, 'merged');
      expect(capture.mock.calls).toEqual(['verification_passed', 'merged', 'closed_out'].map((stage) => ['pipeline_stage_changed', { stage, ...context }]));
      expect(asked).not.toHaveBeenCalled();
    } finally {
      for (const path of ['pipeline-membership-gather', 'github-quota/run-gh', 'telemetry/service']) vi.doUnmock(`../../../../src/lib/${path}.js`);
      vi.unstubAllGlobals();
    }
  });

  it('skips legacy agent rows without a usable model', async () => {
    await expect(resolvePipelineTelemetryContext('PAN-2599', () => ({
      harness: 'claude-code',
    }), () => true, async () => true)).resolves.toBeNull();
    await expect(resolvePipelineTelemetryContext('PAN-2599', () => ({
      harness: 'claude-code',
      model: '   ',
    }), () => true, async () => true)).resolves.toBeNull();
  });

  it('maps model names into the declared privacy-safe families', () => {
    expect(toTelemetryModelFamily('claude-sonnet-5')).toBe('claude');
    expect(toTelemetryModelFamily('gemini-3-pro')).toBe('gemini');
    expect(toTelemetryModelFamily('kimi-k2.5')).toBe('kimi');
    expect(toTelemetryModelFamily('minimax-m2.5')).toBe('minimax');
    expect(toTelemetryModelFamily('glm-5')).toBe('glm');
    expect(toTelemetryModelFamily('mimo-v2')).toBe('mimo');
    expect(toTelemetryModelFamily('local-model')).toBe('other');
  });

  it('does not construct PostHog when telemetry is test-disabled', () => {
    capturePipelineStage('merged', context);

    expect(postHogConstructorMock).not.toHaveBeenCalled();
  });

  it('does not leak telemetry failures into pipeline flows', () => {
    expect(() => capturePipelineStage('closed_out', context, {
      capture: () => { throw new Error('network failure'); },
    })).not.toThrow();
  });
});

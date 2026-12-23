import { describe, expect, it } from 'vitest';
import { isQualifiedAgentId, normalizeAgentId } from '../identity.js';

describe('per-project sequencer ids are singleton runners (PAN-1999)', () => {
  it('normalizeAgentId keeps sequencer-<projectKey> unchanged', () => {
    expect(normalizeAgentId('sequencer-mind-your-now')).toBe('sequencer-mind-your-now');
    expect(normalizeAgentId('sequencer-overdeck')).toBe('sequencer-overdeck');
  });

  it('normalizeAgentId keeps the legacy sequencer-runner id unchanged', () => {
    expect(normalizeAgentId('sequencer-runner')).toBe('sequencer-runner');
  });

  it('isQualifiedAgentId accepts sequencer-<projectKey>', () => {
    expect(isQualifiedAgentId('sequencer-overdeck')).toBe(true);
    expect(isQualifiedAgentId('flywheel-orchestrator')).toBe(true);
  });

  it('still prefixes bare issue ids with agent-', () => {
    expect(normalizeAgentId('PAN-12')).toBe('agent-pan-12');
    expect(isQualifiedAgentId('PAN-12')).toBe(false);
  });
});

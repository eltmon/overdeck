/** PAN-6714 overflow-menu.ac3: the label helpers the overflow menu's title is built from. */
import { describe, expect, it } from 'vitest';
import { effortButtonLabel, sendModeButtonLabel } from '../composerControlLabels';

describe('effortButtonLabel', () => {
  it('reads "Thinking: <level>" from the value', () => {
    expect(effortButtonLabel({ value: 'high' })).toBe('Thinking: high');
  });

  it('reads "Applying…" while pending', () => {
    expect(effortButtonLabel({ value: 'high', pending: true })).toBe('Applying…');
  });

  it('prefers the chip level over the value, e.g. "Thinking: extra high" for an xhigh chip', () => {
    expect(effortButtonLabel({ value: 'high', chip: { level: 'xhigh', source: 'explicit', observed: true } })).toBe('Thinking: extra high');
  });

  it('falls back to medium when the value is not in availableLevels', () => {
    expect(effortButtonLabel({ value: 'high', availableLevels: ['low', 'medium'] })).toBe('Thinking: medium');
  });

  it('returns null when the model has no effort levels', () => {
    expect(effortButtonLabel({ value: 'high', availableLevels: [] })).toBeNull();
  });
});

describe('sendModeButtonLabel', () => {
  it('reads "Send: normally" for the default auto mode', () => {
    expect(sendModeButtonLabel({ value: 'auto', steerKind: 'control-channel' })).toBe('Send: normally');
  });

  it('reads "Send: interrupt now" for steer', () => {
    expect(sendModeButtonLabel({ value: 'steer', steerKind: 'control-channel' })).toBe('Send: interrupt now');
  });
});

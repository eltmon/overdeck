import { describe, expect, it } from 'vitest';
import { autoMergeCanceller } from '../auto-merge-canceller.js';

/** PAN-7352: `cancelled_by` names who cancelled. The credential decides; the header only labels the operator's own. */
describe('autoMergeCanceller', () => {
  const internal = { kind: 'internal-token' } as const;

  it('names the conversation or agent whose `pan` used the internal token', () => {
    expect(autoMergeCanceller(internal, 'conv-flywheel')).toBe('conv-flywheel');
    expect(autoMergeCanceller(internal, 'agent-pan-7176')).toBe('agent-pan-7176');
  });

  it('says operator for the dashboard, an operator shell, and a header that is not an id', () => {
    expect(autoMergeCanceller(null, undefined)).toBe('operator');
    expect(autoMergeCanceller(internal, undefined)).toBe('operator');
    expect(autoMergeCanceller(internal, 'conv-operator-4711')).toBe('operator');
    expect(autoMergeCanceller(internal, 'not an id <b>')).toBe('operator');
  });

  it('ignores the header of a caller whose credential already names it', () => {
    const connector = { kind: 'connector', clientId: 'chat', scopes: [] } as never;
    expect(autoMergeCanceller(connector, 'conv-flywheel')).toBe('connector:chat');
  });
});

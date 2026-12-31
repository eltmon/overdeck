/**
 * PAN-8345: a plan answer goes to the row with the wanted label, or to no row.
 */
import { describe, expect, it } from 'vitest';

import { isPlanAction, planMenuMove } from '../plan-menu.js';

/** Measured with Claude Code 2.1.358, default permission mode. */
const MEASURED = `   Would you like to proceed?

   ❯ 1. Yes, and use auto mode
     2. Yes, manually approve edits
     3. Tell Claude what to change
        shift+tab to approve with this feedback
`;

const screen = (rows: string[]): string => `   Would you like to proceed?\n\n${rows.join('\n')}\n`;

describe('planMenuMove', () => {
  it('moves by the label of the row, from the row the cursor is on', () => {
    expect(planMenuMove(MEASURED, 'approve-auto')).toEqual({ kind: 'move', keys: [] });
    expect(planMenuMove(MEASURED, 'approve-manual')).toEqual({ kind: 'move', keys: ['Down'] });
    expect(planMenuMove(MEASURED, 'reject-feedback')).toEqual({ kind: 'move', keys: ['Down', 'Down'] });

    const onLast = screen(['     1. Yes, and use auto mode', '     2. Yes, manually approve edits', '   ❯ 3. Tell Claude what to change']);
    expect(planMenuMove(onLast, 'approve-manual')).toEqual({ kind: 'move', keys: ['Up'] });
  });

  it('reads the first row of bypass mode as the automatic approval', () => {
    const bypass = screen([
      '   ❯ 1. Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session',
      '     2. Yes, manually approve edits',
      '     3. Tell Claude what to change',
    ]);
    expect(planMenuMove(bypass, 'approve-auto')).toEqual({ kind: 'move', keys: [] });
    expect(planMenuMove(bypass, 'approve-manual')).toEqual({ kind: 'move', keys: ['Down'] });
  });

  it('answers not-offered with the rows it saw', () => {
    expect(planMenuMove(MEASURED, 'reject-ultraplan')).toEqual({
      kind: 'not-offered',
      rows: ['Yes, and use auto mode', 'Yes, manually approve edits', 'Tell Claude what to change'],
    });
  });

  // Synthetic: no Ultraplan row was seen.
  it('finds an added Ultraplan row, so the later rows move down', () => {
    const withUltraplan = screen([
      '   ❯ 1. Yes, and use auto mode',
      '     2. Yes, manually approve edits',
      '     3. No, refine with Ultraplan',
      '     4. Tell Claude what to change',
    ]);
    expect(planMenuMove(withUltraplan, 'reject-ultraplan')).toEqual({ kind: 'move', keys: ['Down', 'Down'] });
    expect(planMenuMove(withUltraplan, 'reject-feedback')).toEqual({ kind: 'move', keys: ['Down', 'Down', 'Down'] });
  });

  // Synthetic: a second row that also begins with "Yes, and".
  it('takes the first row that matches', () => {
    const twoYes = screen([
      '     1. Yes, and use auto mode',
      '   ❯ 2. Yes, and clear the context',
      '     3. Yes, manually approve edits',
    ]);
    expect(planMenuMove(twoYes, 'approve-auto')).toEqual({ kind: 'move', keys: ['Up'] });
    expect(planMenuMove(twoYes, 'approve-manual')).toEqual({ kind: 'move', keys: ['Down'] });
  });

  it.each([
    ['an empty screen', ''],
    ['rows without the question', '   ❯ 1. Yes, and use auto mode\n'],
    ['the question without rows', '   Would you like to proceed?\n'],
    ['rows without a cursor', screen(['     1. Yes, and use auto mode'])],
    ['a list above an answered question', `1. ❯ step\n   Would you like to proceed?\n\n> approved\n`],
  ])('answers no-menu for %s', (_name, text) => {
    expect(planMenuMove(text, 'approve-auto')).toEqual({ kind: 'no-menu' });
  });

  it('knows the four actions and no inherited name', () => {
    expect(['approve-auto', 'approve-manual', 'reject-ultraplan', 'reject-feedback'].every(isPlanAction)).toBe(true);
    expect(isPlanAction('toString')).toBe(false);
  });
});

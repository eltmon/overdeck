/**
 * PAN-8345: choose a row of Claude Code's plan menu by the label on the screen.
 *
 * The number of rows differs between versions and permission modes, so a fixed
 * digit can pick the wrong one. A row that is not there is never guessed.
 * Measured with Claude Code 2.1.358:
 *
 *     Would you like to proceed?
 *
 *     ❯ 1. Yes, and use auto mode
 *       2. Yes, manually approve edits
 *       3. Tell Claude what to change
 *          shift+tab to approve with this feedback
 */

/** The first row that matches wins. No Ultraplan row was seen; its pattern is a guess. */
const ROW_LABELS = {
  'approve-auto': /^Yes, and /i,
  'approve-manual': /manually approve/i,
  'reject-ultraplan': /ultraplan/i,
  'reject-feedback': /tell Claude what to change/i,
};

export type PlanAction = keyof typeof ROW_LABELS;

export type PlanMenuMove =
  | { kind: 'move'; keys: Array<'Up' | 'Down'> }
  | { kind: 'no-menu' }
  | { kind: 'not-offered'; rows: string[] };

const QUESTION = 'Would you like to proceed?';
const MENU_ROW = /^\s*(❯\s*)?(\d+)\.\s+(.*\S)\s*$/;

export function isPlanAction(action: string): action is PlanAction {
  return Object.hasOwn(ROW_LABELS, action);
}

/** The arrow keys that move the cursor of the last plan menu on the screen to the row of `action`. */
export function planMenuMove(screen: string, action: PlanAction): PlanMenuMove {
  const question = screen.lastIndexOf(QUESTION);
  if (question < 0) return { kind: 'no-menu' };

  const rows: string[] = [];
  let cursor = -1;
  for (const line of screen.slice(question + QUESTION.length).split('\n')) {
    const row = MENU_ROW.exec(line);
    if (!row) continue;
    if (row[1]) cursor = rows.length;
    rows.push(row[3]!);
  }
  if (cursor < 0) return { kind: 'no-menu' };

  const target = rows.findIndex((label) => ROW_LABELS[action].test(label));
  if (target < 0) return { kind: 'not-offered', rows };
  const steps = target - cursor;
  return { kind: 'move', keys: Array<'Up' | 'Down'>(Math.abs(steps)).fill(steps > 0 ? 'Down' : 'Up') };
}

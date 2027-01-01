/**
 * Claude Code's question how to resume an old, large session, as a pane
 * capture: the old words, and the words of Claude Code 2.1.358 (PAN-8357).
 */
export const CLAUDE_RESUME_QUESTION_OLD = [
  'This session is 4h 5m old and 146.9k tokens.',
  '',
  'Resuming the full session will consume a substantial portion of your usage limits. We recommend resuming from a summary.',
  '',
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  '',
  'Enter to confirm · Esc to cancel',
].join('\n');

export const CLAUDE_RESUME_QUESTION_NEW = [
  '● The tests pass. I pushed the branch.',
  '✻ Worked for 4m 12s',
  '─'.repeat(80),
  '  This session is 1d 3h old and 324.4k tokens.',
  '',
  '  Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.',
  '',
  '  ❯ 1. Resume from summary (instant, recommended)',
  '    2. Resume full session as-is',
  "    3. Don't ask again",
  '',
  '  enter to confirm · esc to cancel',
].join('\n');

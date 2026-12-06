/**
 * PAN-6224: Claude Code 2.1.337's account dialog and copy confirmation,
 * captured at 120 columns from an isolated tmux socket; the login is a
 * placeholder.
 */
const RULE = '▔'.repeat(120);
const TRANSCRIPT_TAIL = ['● done', ''];

export const CLAUDE_ACCOUNT_DIALOG = [
  ...TRANSCRIPT_TAIL,
  RULE,
  '  This session belongs to another account',
  '',
  '  Started as    another account',
  '  Logged in as  operator@example.com',
  '',
  '  ❯ Exit Claude Code',
  '    Change login',
  '    Copy to operator@example.com and continue',
  '',
  '',
  '  Enter to confirm · Esc to exit',
].join('\n');

export const CLAUDE_ACCOUNT_DIALOG_CURSOR_ON_COPY = CLAUDE_ACCOUNT_DIALOG
  .replace('  ❯ Exit Claude Code', '    Exit Claude Code')
  .replace('    Copy to operator@example.com and continue', '  ❯ Copy to operator@example.com and continue');

export const CLAUDE_ACCOUNT_DIALOG_BELOW_NUMBERED_LIST = ['  1. First step', '  2. Second step', CLAUDE_ACCOUNT_DIALOG].join('\n');

export const CLAUDE_COPY_CONFIRMATION = [
  ...TRANSCRIPT_TAIL,
  RULE,
  '  Copy this session to operator@example.com?',
  '',
  '  Continuing this conversation in a new account shares its history, including the files that Claude read, with that',
  '  account.',
  '',
  '    Continue',
  '  ❯ Go Back',
  '',
  '',
  '  Enter to confirm · Esc to cancel',
].join('\n');

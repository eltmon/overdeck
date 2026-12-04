/**
 * PAN-6014 — which pending permission prompts the inline card may answer and
 * which go to the terminal.
 */
import { describe, expect, it } from 'vitest';

import { permissionPromptView, type TerminalPendingPermission } from '../permissionPromptView';

const SHORT: TerminalPendingPermission = {
  signature: 'Bash command::ls::1:Yes|2:No',
  answerable: true,
  agentLabel: 'Main agent',
  agentKey: 'main',
  toolName: 'Bash',
  header: 'Bash command',
  clipped: false,
  inputPreview: 'ls -la src/lib',
  detailLines: ['ls -la src/lib', 'List the lib directory'],
  reason: null,
  options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'deny', label: 'No' }],
  since: '2026-12-04T10:00:00.000Z',
};

describe('permissionPromptView', () => {
  it('answers a short, whole prompt inline', () => {
    expect(permissionPromptView(SHORT)).toBe('inline');
  });

  it('sends a prompt that is not on screen to the terminal', () => {
    expect(permissionPromptView({ ...SHORT, answerable: false, signature: null, options: [] })).toBe('terminal');
  });

  it('sends a clipped prompt to the terminal', () => {
    expect(permissionPromptView({ ...SHORT, clipped: true, header: null })).toBe('terminal');
  });

  it('sends a prompt with a safety warning to the terminal', () => {
    expect(permissionPromptView({ ...SHORT, reason: 'Dangerous rm operation on possibly-empty variable path: $O/*.txt' })).toBe('terminal');
  });

  it('sends even a short heredoc to the terminal', () => {
    expect(permissionPromptView({ ...SHORT, inputPreview: null, detailLines: ["cat <<'EOF' > note.txt", 'Write the note'] })).toBe('terminal');
    expect(permissionPromptView({ ...SHORT, inputPreview: null, detailLines: ['cat <<EOF'] })).toBe('terminal');
  });

  it('sends a multi-line command (a heredoc) to the terminal', () => {
    expect(permissionPromptView({ ...SHORT, detailLines: ['cat <<EOF > a', 'one', 'two', 'three', 'EOF'] })).toBe('terminal');
  });

  it('sends a wrapped or long line to the terminal', () => {
    expect(permissionPromptView({ ...SHORT, detailLines: ['x'.repeat(121)] })).toBe('terminal');
  });

  // PAN-6014 review: the operator's prompt. Claude Code 2.1.336's wording, from its binary.
  const CANT_RULE_OUT =
    "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal.";

  it('sends a safety note the parser left in the detail lines to the terminal', () => {
    expect(permissionPromptView({ ...SHORT, detailLines: ['rm -rf "$TMPD"/cache', 'Clear the cache', CANT_RULE_OUT] })).toBe('terminal');
    expect(permissionPromptView({ ...SHORT, detailLines: ['rm -rf "$TMPD"/cache', CANT_RULE_OUT.slice(0, 100)] })).toBe('terminal');
  });

  it('sends any third line, recognised or not, to the terminal', () => {
    expect(permissionPromptView({ ...SHORT, detailLines: ['ls -la src/lib', 'List the lib directory', 'Some new note we have never seen'] })).toBe('terminal');
  });

  it('never answers inline from a preview that may be cut off', () => {
    expect(permissionPromptView({ ...SHORT, inputPreview: 'a'.repeat(200) })).toBe('terminal');
    expect(permissionPromptView({ ...SHORT, inputPreview: `${'a'.repeat(100)}\n${'b'.repeat(99)}` })).toBe('terminal');
    expect(permissionPromptView({ ...SHORT, detailLines: [] })).toBe('terminal');
  });

  it('sends box-drawing output to the terminal', () => {
    expect(permissionPromptView({ ...SHORT, detailLines: ['│ sleep 20'] })).toBe('terminal');
  });
});

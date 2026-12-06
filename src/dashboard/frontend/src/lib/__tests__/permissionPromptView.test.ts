/**
 * PAN-6195 — which pending permission prompts the inline card may answer and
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

  it('answers a prompt with a safety warning inline (PAN-6195)', () => {
    expect(permissionPromptView({ ...SHORT, reason: 'Dangerous rm operation on possibly-empty variable path: $O/*.txt' })).toBe('inline');
  });

  it('answers even a short heredoc inline (PAN-6195)', () => {
    expect(permissionPromptView({ ...SHORT, inputPreview: null, detailLines: ["cat <<'EOF' > note.txt", 'Write the note'] })).toBe('inline');
    expect(permissionPromptView({ ...SHORT, inputPreview: null, detailLines: ['cat <<EOF'] })).toBe('inline');
  });

  it('answers a multi-line command (a heredoc) inline (PAN-6195)', () => {
    expect(permissionPromptView({ ...SHORT, detailLines: ['cat <<EOF > a', 'one', 'two', 'three', 'EOF'] })).toBe('inline');
  });

  it('answers a wrapped or long line inline (PAN-6195)', () => {
    expect(permissionPromptView({ ...SHORT, detailLines: ['x'.repeat(121)] })).toBe('inline');
  });

  // PAN-6014/PAN-6195 review: the operator's prompt. Claude Code 2.1.336's wording, from its binary.
  const CANT_RULE_OUT =
    "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal.";

  it('answers a safety note the parser left in the detail lines inline (PAN-6195)', () => {
    expect(permissionPromptView({ ...SHORT, detailLines: ['rm -rf "$TMPD"/cache', 'Clear the cache', CANT_RULE_OUT] })).toBe('inline');
    expect(permissionPromptView({ ...SHORT, detailLines: ['rm -rf "$TMPD"/cache', CANT_RULE_OUT.slice(0, 100)] })).toBe('inline');
  });

  it('answers any third line, recognised or not, inline (PAN-6195)', () => {
    expect(permissionPromptView({ ...SHORT, detailLines: ['ls -la src/lib', 'List the lib directory', 'Some new note we have never seen'] })).toBe('inline');
  });

  it('answers inline even from a preview that may be cut off, as long as there are detail lines (PAN-6195)', () => {
    expect(permissionPromptView({ ...SHORT, inputPreview: 'a'.repeat(200) })).toBe('inline');
    expect(permissionPromptView({ ...SHORT, inputPreview: `${'a'.repeat(100)}\n${'b'.repeat(99)}` })).toBe('inline');
    expect(permissionPromptView({ ...SHORT, detailLines: [] })).toBe('terminal');
  });

  it('answers box-drawing output inline (PAN-6195)', () => {
    expect(permissionPromptView({ ...SHORT, detailLines: ['│ sleep 20'] })).toBe('inline');
  });

  it("answers the operator's 4-row while-read loop with a safety reason inline (PAN-6195)", () => {
    expect(permissionPromptView({
      ...SHORT,
      detailLines: [
        'while read -r f; do',
        'rm -f "$f"',
        "done < <(awk '{print $1}' list.txt)",
        'Clean up stale files from list',
      ],
      reason: CANT_RULE_OUT,
    })).toBe('inline');
  });
});

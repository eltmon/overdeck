import { describe, expect, it } from 'vitest';
import type { TerminalPendingPermission } from './permissionPromptView';
import { permissionAnnounceKey, permissionDetail } from './permissionSpeech';

const PERMISSION: TerminalPendingPermission = {
  signature: 'Bash command::rm::1:Yes|2:No',
  answerable: true,
  agentLabel: 'Main agent',
  agentKey: 'main',
  toolName: 'Bash',
  header: 'Bash command',
  clipped: false,
  inputPreview: null,
  detailLines: ['rm old-list.txt', '  Remove the old list'],
  reason: 'This command deletes a file.',
  options: [],
  since: '2027-01-01T10:00:00.000Z',
};

describe('permissionDetail (PAN-8432)', () => {
  it('says the command and the reason in one line', () => {
    expect(permissionDetail(PERMISSION)).toBe('rm old-list.txt Remove the old list · This command deletes a file.');
  });

  it('says only the command when there is no reason', () => {
    expect(permissionDetail({ ...PERMISSION, reason: null })).toBe('rm old-list.txt Remove the old list');
  });

  it('cuts a command over 200 characters, says so, and keeps the reason', () => {
    expect(permissionDetail({ ...PERMISSION, detailLines: ['a'.repeat(200)], reason: null })).toBe('a'.repeat(200));
    expect(permissionDetail({ ...PERMISSION, detailLines: ['a'.repeat(201)] })).toBe(
      `${'a'.repeat(200)}… Shortened: read the whole command before you answer. · This command deletes a file.`,
    );
  });

  it('sends the person to the terminal when the card cannot show the prompt', () => {
    expect(permissionDetail({ ...PERMISSION, clipped: true })).toBe('Read the command in the terminal.');
  });
});

it('makes the same command, asked again later, a new event', () => {
  expect(permissionAnnounceKey('conv', PERMISSION)).not.toBe(
    permissionAnnounceKey('conv', { ...PERMISSION, since: '2027-01-01T11:00:00.000Z' }),
  );
});

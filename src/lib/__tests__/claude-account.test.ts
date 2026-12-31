import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isRefusedSinceLaunch,
  claudeLaunchAccountPath,
  writeClaudeLaunchAccount,
  readClaudeLaunchAccount,
  transcriptAccountEvidence,
  readTranscriptAccountEvidence,
} from '../claude-account.js';

const REFUSAL_RECORD = JSON.stringify({
  type: 'assistant',
  timestamp: '2026-12-09T17:00:00.000Z',
  isApiErrorMessage: true,
  apiError: 'stored_login_refused',
  message: { content: "This session belongs to another account, so nothing was sent." },
});
const METADATA_LINES = [
  JSON.stringify({ type: 'data-flow-incomplete' }),
  JSON.stringify({ type: 'last-prompt' }),
  JSON.stringify({ type: 'data-flow-records' }),
  JSON.stringify({ type: 'api-request-route' }),
  JSON.stringify({ type: 'cost-state' }),
];
const OWNER_LINE = JSON.stringify({
  type: 'session-owner',
  accountUuid: 'acct-owner-1',
  organizationUuid: 'org-owner-1',
  via: 'login',
  sessionId: 'sess-1',
});

describe('isRefusedSinceLaunch (PAN-8182 D-1)', () => {
  const stamp = { accountUuid: 'a', organizationUuid: 'o', launchedAt: '2026-12-09T17:00:00.000Z' };

  it('is true for a refusal at or after the launch stamp', () => {
    expect(isRefusedSinceLaunch({ refusedAt: '2026-12-09T17:00:00.000Z' }, stamp)).toBe(true);
    expect(isRefusedSinceLaunch({ refusedAt: '2026-12-09T17:00:00.001Z' }, stamp)).toBe(true);
  });

  it('is false for a refusal from before the launch stamp', () => {
    expect(isRefusedSinceLaunch({ refusedAt: '2026-12-09T16:59:59.999Z' }, stamp)).toBe(false);
  });

  it('is true for any refusal without a stamp', () => {
    expect(isRefusedSinceLaunch({ refusedAt: '2026-12-09T16:00:00.000Z' }, null)).toBe(true);
  });

  it('is false without a refusal or without a transcript, whatever account the stamp names', () => {
    expect(isRefusedSinceLaunch({ refusedAt: null }, stamp)).toBe(false);
    expect(isRefusedSinceLaunch(null, stamp)).toBe(false);
    expect(isRefusedSinceLaunch(null, null)).toBe(false);
  });
});

describe('transcriptAccountEvidence (ac2, ac3, ac5)', () => {
  it('finds a refusal past five trailing metadata lines (ac2)', () => {
    const lines = [OWNER_LINE, REFUSAL_RECORD, ...METADATA_LINES];
    const evidence = transcriptAccountEvidence(lines.join('\n'), false);
    expect(evidence.refusedAt).toBe('2026-12-09T17:00:00.000Z');
  });

  it('ignores refusal text inside a user record (ac3)', () => {
    const userRecord = JSON.stringify({
      type: 'user',
      timestamp: '2026-12-09T17:05:00.000Z',
      message: { content: 'apiError stored_login_refused is just text here' },
    });
    const lines = [OWNER_LINE, REFUSAL_RECORD, userRecord];
    const evidence = transcriptAccountEvidence(lines.join('\n'), false);
    expect(evidence.refusedAt).toBeNull();
  });

  it('gives null when a normal assistant reply follows the refusal (ac3)', () => {
    const normalReply = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-09T17:10:00.000Z',
      message: { content: 'All set.' },
    });
    const lines = [OWNER_LINE, REFUSAL_RECORD, ...METADATA_LINES, normalReply];
    const evidence = transcriptAccountEvidence(lines.join('\n'), false);
    expect(evidence.refusedAt).toBeNull();
  });

  it('skips sidechain records when looking for the newest user/assistant record', () => {
    const sidechainReply = JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      timestamp: '2026-12-09T17:15:00.000Z',
      message: { content: 'subagent note' },
    });
    const lines = [OWNER_LINE, REFUSAL_RECORD, ...METADATA_LINES, sidechainReply];
    const evidence = transcriptAccountEvidence(lines.join('\n'), false);
    expect(evidence.refusedAt).toBe('2026-12-09T17:00:00.000Z');
  });

  it('drops the first line of a tail that starts in the middle of the file', () => {
    expect(transcriptAccountEvidence(REFUSAL_RECORD, true).refusedAt).toBeNull();
    expect(transcriptAccountEvidence(`rtial":"record"}\n${REFUSAL_RECORD}`, true).refusedAt).toBe('2026-12-09T17:00:00.000Z');
  });

  it('returns null for an empty transcript', () => {
    expect(transcriptAccountEvidence('', false).refusedAt).toBeNull();
  });
});

describe('readTranscriptAccountEvidence', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-account-transcript-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads the refusal evidence from a real transcript file', async () => {
    const path = join(dir, 'session.jsonl');
    writeFileSync(path, [OWNER_LINE, REFUSAL_RECORD, ...METADATA_LINES].join('\n'), 'utf-8');
    const evidence = await readTranscriptAccountEvidence(path);
    expect(evidence).toEqual({ refusedAt: '2026-12-09T17:00:00.000Z' });
  });

  it('returns null when the transcript file does not exist', async () => {
    expect(await readTranscriptAccountEvidence(join(dir, 'missing.jsonl'))).toBeNull();
  });
});

describe('writeClaudeLaunchAccount / readClaudeLaunchAccount (ac4)', () => {
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env['OVERDECK_HOME'];
    home = mkdtempSync(join(tmpdir(), 'claude-launch-account-home-'));
    process.env['OVERDECK_HOME'] = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['OVERDECK_HOME'];
    else process.env['OVERDECK_HOME'] = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('round-trips accountUuid, organizationUuid and launchedAt, with mode 0600', async () => {
    const paneName = 'agent-pan-9999';
    const now = new Date('2026-12-09T18:00:00.000Z');
    await writeClaudeLaunchAccount(paneName, { accountUuid: 'acct-1', organizationUuid: 'org-1' }, now);

    const stamp = await readClaudeLaunchAccount(paneName);
    expect(stamp).toEqual({ accountUuid: 'acct-1', organizationUuid: 'org-1', launchedAt: now.toISOString() });

    const mode = statSync(claudeLaunchAccountPath(paneName)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('removes the stamp file when the identity is null', async () => {
    const paneName = 'agent-pan-8888';
    await writeClaudeLaunchAccount(paneName, { accountUuid: 'acct-1', organizationUuid: null });
    expect(await readClaudeLaunchAccount(paneName)).not.toBeNull();

    await writeClaudeLaunchAccount(paneName, null);
    expect(await readClaudeLaunchAccount(paneName)).toBeNull();
  });

  it('returns null when there is no stamp file', async () => {
    expect(await readClaudeLaunchAccount('agent-never-launched')).toBeNull();
  });
});

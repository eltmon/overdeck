import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendFreshBriefingUpdate,
  BRIEFING_UPDATE_TAG,
  readSessionDelivery,
  recordBriefingSessionStart,
  recordSessionDelivery,
} from '../../src/lib/briefing-freshness.js';

let tempDir: string | null = null;
let originalHome: string | undefined;

beforeEach(async () => {
  originalHome = process.env.OVERDECK_HOME;
  tempDir = await mkdtemp(join(tmpdir(), 'pan-briefing-freshness-'));
  process.env.OVERDECK_HOME = tempDir;
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = null;
});

const LIMIT = 2_000;
const briefingFile = () => join(tempDir!, 'session-context.md');
const markerFile = (sessionId: string) => join(tempDir!, 'briefing', 'sessions', `${Buffer.from(sessionId).toString('base64url')}.json`);

function writeStatuses(agents: number, ...statuses: string[]) {
  return writeFile(briefingFile(), [
    '# Working Inside Overdeck', '', '## Current Workspace', '', `- Running agents: ${agents}`, '',
    'Recent workspace statuses:', ...statuses, '', '## Knowledge Registry', '', '- No entries.', '',
  ].join('\n'), 'utf8');
}

/** One message: what it adds, recorded as sent. */
async function message(sessionId: string, maxChars = LIMIT) {
  const result = await appendFreshBriefingUpdate({ sessionId, context: '', maxChars });
  await recordSessionDelivery(sessionId, { briefingLines: result.briefingLines });
  return result;
}

const linesOf = (context: string) => context.split('\n').slice(1, -1);

describe('briefing freshness', () => {
  it('sends only the status line that changed, once', async () => {
    await writeStatuses(3, '- PAN-1: building', '- PAN-2: in review');
    await recordBriefingSessionStart({ sessionId: 's1' });
    expect(await message('s1')).toEqual({ context: '', injected: false, briefingLines: [] });

    await writeStatuses(9, '- PAN-1: building', '- PAN-2: merged');
    const changed = await appendFreshBriefingUpdate({ sessionId: 's1', context: '<memory>context</memory>', maxChars: LIMIT });
    expect(changed.context).toMatch(new RegExp(`^<memory>context</memory>\\n<${BRIEFING_UPDATE_TAG} mtime="[^"]+">\\n- PAN-2: merged\\n</${BRIEFING_UPDATE_TAG}>$`));
    expect(changed).toMatchObject({ injected: true, briefingLines: ['- PAN-2: merged'] });

    // Not recorded yet, as after an answer that ran out of time: it comes again.
    expect(linesOf((await message('s1')).context)).toEqual(['- PAN-2: merged']);
    expect((await message('s1')).context).toBe('');
  });

  it('sends a line that did not fit with a later message', async () => {
    await writeStatuses(1);
    await recordBriefingSessionStart({ sessionId: 's2' });
    const long = [`- PAN-1: ${'a'.repeat(150)}`, `- PAN-2: ${'b'.repeat(150)}`];
    await writeStatuses(1, ...long);

    const first = await message('s2', 350);
    expect(first.context.length).toBeLessThanOrEqual(350);
    expect(linesOf(first.context)).toEqual([long[0]]);
    expect(linesOf((await message('s2', 350)).context)).toEqual([long[1]]);
  });

  it('treats the current lines as known when no SessionStart came', async () => {
    await writeStatuses(1, '- PAN-1: building');
    expect((await message('s3')).context).toBe('');
    await writeStatuses(1, '- PAN-1: merged');
    expect(linesOf((await message('s3')).context)).toEqual(['- PAN-1: merged']);
  });

  it('counts all lines of a briefing without the workspace section', async () => {
    await writeFile(briefingFile(), '# First\n', 'utf8');
    await recordBriefingSessionStart({ sessionId: 's4' });
    await writeFile(briefingFile(), '# First\n\nsecond\n', 'utf8');
    expect(linesOf((await message('s4')).context)).toEqual(['second']);
  });

  it('adds nothing without a briefing file', async () => {
    expect(await appendFreshBriefingUpdate({ sessionId: 's5', context: 'existing', maxChars: LIMIT }))
      .toEqual({ context: 'existing', injected: false, briefingLines: [] });
  });

  it('remembers the knowledge index over a new SessionStart, and reads an old or broken marker as not sent', async () => {
    expect(await readSessionDelivery('s6')).toEqual({ knowledgeSent: false });
    await recordSessionDelivery('s6', { knowledge: true });
    await recordSessionDelivery('s6', { briefingLines: ['x'] });
    await recordBriefingSessionStart({ sessionId: 's6' });
    expect(await readSessionDelivery('s6')).toEqual({ knowledgeSent: true });

    await writeFile(markerFile('s6'), JSON.stringify({ sessionId: 's6', sessionStartedAtMs: 1, lastInjectedBriefingMtimeMs: 5 }), 'utf8');
    expect(await readSessionDelivery('s6')).toEqual({ knowledgeSent: false });
    await writeFile(markerFile('s6'), '', 'utf8');
    expect(await readSessionDelivery('s6')).toEqual({ knowledgeSent: false });
  });
});

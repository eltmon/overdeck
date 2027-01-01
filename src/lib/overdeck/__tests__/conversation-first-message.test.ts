/**
 * PAN-6034 (WI-3): prepareFirstMessage validates Home's draft attachments,
 * composes the first message like the conversation composer and moves the
 * draft folder into the new conversation's folder. Real files in a temp
 * OVERDECK_HOME.
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listConversationSkillStates = vi.hoisted(() => vi.fn(async (_scope: unknown) => ({
  skills: [{ name: 'docx', enabled: true, userInvoked: false }],
})));
vi.mock('../../skill-overrides/conversation-scope.js', () => ({ listConversationSkillStates }));

import { prepareFirstMessage, type FirstMessage } from '../conversation-first-message.js';

const DRAFT_ID = '0b6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b';
const CONV = 'bright-river';

const originalHome = process.env.OVERDECK_HOME;
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6034-first-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

const attachmentsDir = (name: string) => join(home, 'conversation-attachments', name);

async function draftFile(fileName: string, draftId = DRAFT_ID): Promise<string> {
  const dir = attachmentsDir(`draft-${draftId}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, fileName);
  await writeFile(path, 'bytes');
  return path;
}

function prepare(body: Record<string, unknown>, opts: { harness?: 'claude-code' | 'codex'; model?: string } = {}) {
  return prepareFirstMessage({ body, conversationName: CONV, harness: opts.harness ?? 'claude-code', model: opts.model });
}

const SKILL_SCOPE = { cwd: '/work', issueId: 'PAN-1', skillOverrides: { docx: true } };

function refusal(result: FirstMessage): { status: number; body: unknown } {
  if (result.ok) throw new Error('expected a refusal');
  return { status: result.response.status, body: JSON.parse(new TextDecoder().decode((result.response.body as { body: Uint8Array }).body)) };
}

describe('prepareFirstMessage', () => {
  it('passes a plain first message through unchanged', async () => {
    const result = await prepare({ message: 'fix the flaky test\nthen push' });
    expect(result).toEqual({ ok: true, message: 'fix the flaky test\nthen push', titleText: 'fix the flaky test\nthen push', moveDraft: null });
  });

  it('converts a typed skill for the harness and keeps the title as typed (PAN-7868)', async () => {
    const result = await prepareFirstMessage({
      body: { message: '/docx the report' }, conversationName: CONV, harness: 'codex', model: undefined, skillScope: SKILL_SCOPE,
    });
    expect(result).toMatchObject({ ok: true, message: '$docx the report', titleText: '/docx the report' });
    expect(listConversationSkillStates).toHaveBeenCalledWith(SKILL_SCOPE);
  });

  it('converts a typed skill that follows an attachment (PAN-7868)', async () => {
    const uploaded = await draftFile('a1.txt');
    const result = await prepareFirstMessage({
      body: { message: '/docx the report', draftId: DRAFT_ID, attachments: [uploaded] },
      conversationName: CONV, harness: 'codex', model: undefined, skillScope: SKILL_SCOPE,
    });
    const moved = join(attachmentsDir(CONV), 'a1.txt');
    expect(result).toMatchObject({
      ok: true,
      message: `Use the Read tool to inspect these attached files:\n- ${moved}\n\nMessage:\n$docx the report`,
      titleText: '/docx the report',
    });
  });

  it('refuses a message with deliverFirstMessage false, even without attachments', async () => {
    const result = await prepare({ message: 'hello', deliverFirstMessage: false });
    expect(refusal(result)).toEqual({ status: 400, body: { error: 'message must be empty when deliverFirstMessage is false' } });
  });

  it('puts @<moved path> lines before the text and moves the draft folder', async () => {
    const uploaded = await draftFile('a1.png');
    const result = await prepare({ message: 'what is this?', draftId: DRAFT_ID, attachments: [uploaded] });
    if (!result.ok) throw new Error('expected ok');
    const moved = join(attachmentsDir(CONV), 'a1.png');
    expect(result.message).toBe(`@${moved}\nwhat is this?`);
    expect(result.titleText).toBe('what is this?');
    expect(existsSync(uploaded)).toBe(true);

    expect(await result.moveDraft?.()).toEqual([moved]);
    expect(readFileSync(moved, 'utf8')).toBe('bytes');
    expect(existsSync(attachmentsDir(`draft-${DRAFT_ID}`))).toBe(false);
  });

  it('quotes the moved paths when the home folder has a space (PAN-8238)', async () => {
    home = join(home, 'Jörg Test');
    process.env.OVERDECK_HOME = home;
    const uploaded = await draftFile('a1.png');
    const result = await prepare({ message: 'look', draftId: DRAFT_ID, attachments: [uploaded] });
    expect(result).toMatchObject({ ok: true, message: `@"${join(attachmentsDir(CONV), 'a1.png')}"\nlook`, titleText: 'look' });
    const asList = await prepare({ message: 'look', draftId: DRAFT_ID, attachments: [uploaded] }, { harness: 'codex' });
    expect(asList).toMatchObject({ message: `Use the Read tool to inspect these attached files:\n- ${join(attachmentsDir(CONV), 'a1.png')}\n\nMessage:\nlook` });
  });

  it('points draft paths named in the text at the moved files (PAN-6041)', async () => {
    const uploaded = await draftFile('shot.png');
    const result = await prepare({ message: `Apply this note.\n**Screenshot:** \`${uploaded}\``, draftId: DRAFT_ID, attachments: [uploaded] });
    if (!result.ok) throw new Error('expected ok');
    const moved = join(attachmentsDir(CONV), 'shot.png');
    expect(result.message).toBe(`@${moved}\nApply this note.\n**Screenshot:** \`${moved}\``);
    expect(result.message).not.toContain(`draft-${DRAFT_ID}`);
  });

  it('applies the harness transform for a harness that reads attachment paths', async () => {
    const uploaded = await draftFile('notes.pdf');
    const result = await prepare({ message: '', draftId: DRAFT_ID, attachments: [uploaded] }, { harness: 'codex' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.message).toBe(`Use the Read tool to inspect these attached files, then describe what you see:\n- ${join(attachmentsDir(CONV), 'notes.pdf')}`);
    expect(result.titleText).toBe('');
  });

  it('refuses a path outside the draft folder', async () => {
    await draftFile('a1.png');
    const other = await draftFile('b2.png', '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d');
    const result = await prepare({ message: 'x', draftId: DRAFT_ID, attachments: [other] });
    expect(refusal(result)).toEqual({ status: 400, body: { error: 'One or more attached files are unavailable' } });
  });

  it('refuses a bad draftId and more than 64 paths', async () => {
    const uploaded = await draftFile('a1.png');
    expect(refusal(await prepare({ message: 'x', draftId: 'not-a-uuid', attachments: [uploaded] })).body).toEqual({ error: 'Invalid draftId' });
    const many = Array.from({ length: 65 }, () => uploaded);
    expect(refusal(await prepare({ message: 'x', draftId: DRAFT_ID, attachments: many })).status).toBe(400);
  });

  it('returns no message but a move when deliverFirstMessage is false', async () => {
    const uploaded = await draftFile('a1.png');
    const result = await prepare({ deliverFirstMessage: false, draftId: DRAFT_ID, attachments: [uploaded] });
    if (!result.ok) throw new Error('expected ok');
    expect(result.message).toBe('');
    expect(result.titleText).toBe('');
    expect(await result.moveDraft?.()).toEqual([join(attachmentsDir(CONV), 'a1.png')]);
  });

  it('refuses images alone for a text-only model', async () => {
    const uploaded = await draftFile('a1.png');
    const result = await prepare({ draftId: DRAFT_ID, attachments: [uploaded] }, { model: 'glm-5.2' });
    expect(refusal(result)).toEqual({
      status: 422,
      body: { error: "glm-5.2 can't read images. Switch to a vision-capable model to send images." },
    });
  });

  it('says how many pictures the model does not get, and still sends the text (PAN-7891)', async () => {
    const picture = await draftFile('shot.png');
    const body = { message: 'look at this', draftId: DRAFT_ID, attachments: [picture] };
    expect(await prepare(body, { model: 'glm-5.2' })).toMatchObject({ ok: true, message: 'look at this', imagesDropped: 1 });
    expect(await prepare(body)).toMatchObject({ ok: true, imagesDropped: 0 });
  });
});

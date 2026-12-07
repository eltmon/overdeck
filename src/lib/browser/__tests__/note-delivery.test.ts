import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { BrowserNote } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ensureConversationAttachmentDir,
  getConversationAttachmentDir,
  hasConversationAttachment,
} from '../../../dashboard/server/services/conversation-attachments.js';
import { draftAttachmentDirName } from '../../overdeck/conversation-drafts.js';
import { getOverdeckHome } from '../../paths.js';
import {
  DeliveryTargetNotFoundError,
  isRemoteAgent,
  type NoteDeliveryDeps,
  NotesGoneError,
  prepareNotesForDelivery,
  SENT_RETENTION_MS,
  sentNotesRoot,
  TooManyNoteFilesError,
} from '../design/note-delivery.js';

// PAN-6041 (WI-2, PRD §5.2): copying notes' files to the send target before delivery.

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const DRAFT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const CONVERSATION = 'conv-notes-test';

let sourceDir: string;

const note = (id: string, overrides: Partial<BrowserNote> = {}): BrowserNote => ({
  id,
  tabId: 'tab-1',
  kind: 'region',
  page: {
    sanitizedUrl: 'https://shop.example/cart',
    title: 'Cart',
    viewportWidth: 1280,
    viewportHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    capturedAt: '2026-12-05T21:00:00.000Z',
  },
  comment: `note ${id}`,
  intent: 'change',
  priority: 'suggestion',
  elements: [],
  regions: [{ x: 1, y: 2, width: 30, height: 40 }],
  styleChanges: [],
  screenshot: null,
  screenshotFailed: false,
  images: [],
  createdAt: '2026-12-05T21:00:00.000Z',
  ...overrides,
});

/** A note whose screenshot and one pasted image exist under the source folder. */
function noteWithFiles(id: string): BrowserNote {
  const screenshot = join(sourceDir, `${id}.png`);
  const image = join(sourceDir, `${id}-img.jpg`);
  writeFileSync(screenshot, 'png');
  writeFileSync(image, 'jpg');
  return note(id, {
    screenshot: { path: screenshot, width: 4, height: 3, bytes: 3 },
    images: [{ id: `${id}-img`, path: image, name: 'paste.jpg', mimeType: 'image/jpeg' }],
  });
}

function deps(notes: BrowserNote[], overrides: Partial<NoteDeliveryDeps> = {}): NoteDeliveryDeps {
  return {
    listNotes: async () => notes,
    conversationExists: (name) => name === CONVERSATION,
    agentExists: (agentId) => agentId === 'agent-pan-1' || agentId === 'agent-remote',
    conversationAttachmentDir: (name) => ensureConversationAttachmentDir(name),
    draftAttachmentDir: (draftId) => ensureConversationAttachmentDir(draftAttachmentDirName(draftId)),
    isRemoteAgent,
    now: () => NOW,
    ...overrides,
  };
}

beforeEach(() => {
  sourceDir = join(getOverdeckHome(), 'browser', 'notes', 'tab-1');
  mkdirSync(sourceDir, { recursive: true });
});

afterEach(() => {
  rmSync(join(getOverdeckHome(), 'browser'), { recursive: true, force: true });
  rmSync(join(getOverdeckHome(), 'agents', 'agent-remote'), { recursive: true, force: true });
  rmSync(getConversationAttachmentDir(CONVERSATION), { recursive: true, force: true });
  rmSync(getConversationAttachmentDir(draftAttachmentDirName(DRAFT_ID)), { recursive: true, force: true });
});

describe('prepareNotesForDelivery (PAN-6041)', () => {
  it('copies a conversation target into its attachment folder', async () => {
    const source = noteWithFiles('n1');
    const prepared = await prepareNotesForDelivery(
      'tab-1',
      { noteIds: ['n1'], target: { kind: 'conversation', name: CONVERSATION } },
      deps([source]),
    );
    const dir = getConversationAttachmentDir(CONVERSATION);
    expect(prepared.attachmentPaths).toHaveLength(2);
    const [screenshot, image] = prepared.attachmentPaths;
    expect(screenshot!.startsWith(`${dir}/`)).toBe(true);
    expect(screenshot!.endsWith('.png')).toBe(true);
    expect(image!.endsWith('.jpg')).toBe(true);
    expect(prepared.notes[0]!.screenshot!.path).toBe(screenshot);
    expect(prepared.notes[0]!.images[0]!.path).toBe(image);
    expect(await hasConversationAttachment(CONVERSATION, screenshot!)).toBe(true);
    // The source stays: the note is still in the tray until the send is confirmed.
    expect(existsSync(source.screenshot!.path)).toBe(true);
  });

  it('copies a draft target into draft-<id>/', async () => {
    const prepared = await prepareNotesForDelivery(
      'tab-1',
      { noteIds: ['n1'], target: { kind: 'draft', draftId: DRAFT_ID } },
      deps([noteWithFiles('n1')]),
    );
    const dir = getConversationAttachmentDir(draftAttachmentDirName(DRAFT_ID));
    expect(prepared.attachmentPaths.every((path) => path.startsWith(`${dir}/`))).toBe(true);
    expect(readdirSync(dir)).toHaveLength(2);
  });

  it('refuses a malformed draft id', async () => {
    await expect(
      prepareNotesForDelivery('tab-1', { noteIds: ['n1'], target: { kind: 'draft', draftId: '../x' } }, deps([note('n1')])),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('copies a local agent target into browser/sent/<uuid>/ and returns no attachment paths', async () => {
    const prepared = await prepareNotesForDelivery(
      'tab-1',
      { noteIds: ['n1'], target: { kind: 'agent', agentId: 'agent-pan-1' } },
      deps([noteWithFiles('n1')]),
    );
    expect(prepared.attachmentPaths).toEqual([]);
    const [folder] = readdirSync(sentNotesRoot());
    expect(folder).toMatch(/^[0-9a-f-]{36}$/);
    expect(prepared.notes[0]!.screenshot!.path.startsWith(join(sentNotesRoot(), folder!) + '/')).toBe(true);
    expect(readdirSync(join(sentNotesRoot(), folder!))).toHaveLength(2);
  });

  it('copies nothing for a remote agent, nulls screenshots and warns', async () => {
    const agentDir = join(getOverdeckHome(), 'agents', 'agent-remote');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'remote-state.json'), JSON.stringify({ id: 'agent-remote', location: 'remote', vmName: 'vm-1' }));
    const prepared = await prepareNotesForDelivery(
      'tab-1',
      { noteIds: ['n1'], target: { kind: 'agent', agentId: 'agent-remote' } },
      deps([noteWithFiles('n1')]),
    );
    expect(prepared.notes[0]).toMatchObject({ screenshot: null, images: [] });
    expect(prepared.attachmentPaths).toEqual([]);
    expect(prepared.warnings).toEqual([
      'Screenshots were not sent: agent-remote runs on a remote machine and cannot read files on this one.',
    ]);
    expect(existsSync(sentNotesRoot())).toBe(false);
  });

  it('refuses an unknown or unsafe agent and an unknown conversation', async () => {
    const one = deps([note('n1')]);
    await expect(
      prepareNotesForDelivery('tab-1', { noteIds: ['n1'], target: { kind: 'agent', agentId: 'agent-nope' } }, one),
    ).rejects.toMatchObject({ code: 'agent_not_found' });
    await expect(
      prepareNotesForDelivery('tab-1', { noteIds: ['n1'], target: { kind: 'agent', agentId: '../etc' } }, one),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      prepareNotesForDelivery('tab-1', { noteIds: ['n1'], target: { kind: 'conversation', name: 'nope' } }, one),
    ).rejects.toBeInstanceOf(DeliveryTargetNotFoundError);
  });

  it('refuses 65 files with too_many_files and copies nothing', async () => {
    const images = Array.from({ length: 64 }, (_, index) => ({
      id: `i${index}`,
      path: join(sourceDir, `i${index}.png`),
      name: 'x.png',
      mimeType: 'image/png',
    }));
    const heavy = note('n1', { screenshot: { path: join(sourceDir, 'n1.png'), width: 1, height: 1, bytes: 1 }, images });
    const refusal = prepareNotesForDelivery(
      'tab-1',
      { noteIds: ['n1'], target: { kind: 'conversation', name: CONVERSATION } },
      deps([heavy]),
    );
    await expect(refusal).rejects.toBeInstanceOf(TooManyNoteFilesError);
    await expect(refusal).rejects.toThrow('These notes carry 65 files; one message can carry 64. Send fewer notes at a time.');
    expect(existsSync(getConversationAttachmentDir(CONVERSATION))).toBe(false);
  });

  it('reports unknown ids and refuses when none exist', async () => {
    const prepared = await prepareNotesForDelivery(
      'tab-1',
      { noteIds: ['gone', 'n2', 'n1'], target: { kind: 'conversation', name: CONVERSATION } },
      deps([note('n1'), note('n2')]),
    );
    expect(prepared.notes.map((entry) => entry.id)).toEqual(['n2', 'n1']);
    expect(prepared.missingNoteIds).toEqual(['gone']);
    await expect(
      prepareNotesForDelivery('tab-1', { noteIds: ['gone'], target: { kind: 'conversation', name: CONVERSATION } }, deps([note('n1')])),
    ).rejects.toBeInstanceOf(NotesGoneError);
  });

  it('warns about a missing screenshot and keeps the note', async () => {
    const lost = note('n1', { screenshot: { path: join(sourceDir, 'missing.png'), width: 1, height: 1, bytes: 1 } });
    const prepared = await prepareNotesForDelivery(
      'tab-1',
      { noteIds: ['n1'], target: { kind: 'conversation', name: CONVERSATION } },
      deps([lost]),
    );
    expect(prepared.notes[0]!.screenshot).toBeNull();
    expect(prepared.attachmentPaths).toEqual([]);
    expect(prepared.warnings).toEqual(['The screenshot of note 1 is missing.']);
  });

  it('prunes sent folders older than 30 days and keeps younger ones', async () => {
    const old = join(sentNotesRoot(), 'old');
    const young = join(sentNotesRoot(), 'young');
    mkdirSync(old, { recursive: true });
    mkdirSync(young, { recursive: true });
    utimesSync(old, new Date(NOW - 31 * DAY), new Date(NOW - 31 * DAY));
    utimesSync(young, new Date(NOW - 29 * DAY), new Date(NOW - 29 * DAY));
    expect(SENT_RETENTION_MS).toBe(30 * DAY);
    await prepareNotesForDelivery('tab-1', { noteIds: ['n1'], target: { kind: 'agent', agentId: 'agent-pan-1' } }, deps([note('n1')]));
    expect(existsSync(old)).toBe(false);
    expect(existsSync(young)).toBe(true);
  });
});

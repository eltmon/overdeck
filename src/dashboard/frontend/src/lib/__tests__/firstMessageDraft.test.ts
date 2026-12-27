/** PAN-7493 WI-3: the unsent first message, with its files, survives a closed box and a reload. */
import { createElement, useRef } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import type { LexicalEditor } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeUploadXhr } from '../../test-utils/fakeUploadXhr';
import { ComposerPromptEditor } from '../../components/chat/ComposerPromptEditor';
import { useComposerRestoreTarget } from '../../components/chat/useComposerRestoreTarget';
import { loadDraft, saveDraft } from '../composerDraft';
import { getComposerRestoreTarget, getConversationAttachments, resetComposerStore, useComposerStore } from '../composerStore';
import {
  draftIdFor,
  forgetDraftText,
  forgetFirstMessageDraft,
  hasFilesToRestore,
  hasFirstMessageDraft,
  resetFirstMessageDrafts,
  restoreDraftFiles,
} from '../firstMessageDraft';

const KEY = 'project-home:demo';
const STORED = `overdeck:draft-files:${KEY}`;
const FOLDER = '/home/.overdeck/conversation-attachments';

const slice = (draftId: string) => `home-draft:${draftId}`;
const stored = () => JSON.parse(localStorage.getItem(STORED) ?? 'null') as { draftId: string; files: { id: string; name: string; path: string }[] } | null;
const storedNames = () => stored()?.files.map((file) => file.name) ?? [];

/** Adds a file and returns its upload, which is still running. */
function add(draftId: string, name: string, store = useComposerStore): FakeUploadXhr {
  store.getState().enqueueAttachments(slice(draftId), [new File(['x'], name, { type: name.endsWith('.png') ? 'image/png' : 'text/markdown' })]);
  return FakeUploadXhr.instances.at(-1)!;
}
async function finish(xhr: FakeUploadXhr, path: string): Promise<void> {
  xhr.respond(200, JSON.stringify({ path }));
  await vi.waitFor(() => expect(localStorage.getItem(STORED)).toContain(path));
}
/** What a reload does: the page's memory goes, localStorage stays. */
function reload(): void {
  resetFirstMessageDrafts();
  resetComposerStore();
}

function Box() {
  const editorRef = useRef<LexicalEditor | null>(null);
  useComposerRestoreTarget(editorRef, KEY);
  return createElement(ComposerPromptEditor, {
    conversationName: KEY, slashCommandsEnabled: false, onCommandKeyDown: () => {}, editorRef,
  });
}

beforeEach(() => {
  localStorage.clear();
  FakeUploadXhr.instances = [];
  vi.stubGlobal('XMLHttpRequest', FakeUploadXhr);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('bytes')));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  reload();
  vi.unstubAllGlobals();
});

describe('a stored first message', () => {
  it('gives one key one draft id, also after a reload', () => {
    const id = draftIdFor(KEY);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(draftIdFor(KEY)).toBe(id);
    reload();
    expect(draftIdFor(KEY)).toBe(id);
    expect(draftIdFor('project-home:other')).not.toBe(id);
  });

  it('brings an uploaded picture back after a reload', async () => {
    const id = draftIdFor(KEY);
    await finish(add(id, 'shot.png'), `${FOLDER}/draft-${id}/a1.png`);
    reload();
    expect(hasFilesToRestore(KEY)).toBe(true);
    await restoreDraftFiles(KEY);

    expect(fetch).toHaveBeenCalledWith(`/api/conversations/draft-${id}/attachments/a1.png`);
    const [restored] = getConversationAttachments(slice(id));
    expect(restored).toMatchObject({ kind: 'image', serverPath: `${FOLDER}/draft-${id}/a1.png`, error: null, conversationName: slice(id) });
    expect(restored!.file.name).toBe('shot.png');
    expect(restored!.file.type).toBe('image/png');
    expect(restored!.previewUrl).toMatch(/^blob:/);
    expect(hasFilesToRestore(KEY)).toBe(false);

    await restoreDraftFiles(KEY);
    expect(getConversationAttachments(slice(id))).toHaveLength(1);
  });

  it('keeps an upload that ends after the box closed', async () => {
    const id = draftIdFor(KEY);
    const xhr = add(id, 'notes.md');
    expect(storedNames()).toEqual([]);
    // No component is mounted here at all: only the subscription can save it.
    await finish(xhr, '/draft/notes.md');
    expect(storedNames()).toEqual(['notes.md']);
  });

  it('deletes only the removed file', async () => {
    const id = draftIdFor(KEY);
    await finish(add(id, 'one.md'), '/draft/one.md');
    await finish(add(id, 'two.md'), '/draft/two.md');
    const [one] = getConversationAttachments(slice(id));
    useComposerStore.getState().removeAttachment(slice(id), one!.id);
    expect(storedNames()).toEqual(['two.md']);
  });

  it('shows a card for a stored file that is gone, and removing the card removes the file', async () => {
    const id = draftIdFor(KEY);
    await finish(add(id, 'shot.png'), '/draft/a1.png');
    reload();
    vi.mocked(fetch).mockResolvedValue(new Response('', { status: 404 }));
    await restoreDraftFiles(KEY);

    const [card] = getConversationAttachments(slice(id));
    expect(card).toMatchObject({ serverPath: null, previewUrl: null, retryable: false, error: 'the stored copy is gone. Attach the file again.' });
    expect(card!.file.name).toBe('shot.png');
    useComposerStore.getState().removeAttachment(slice(id), card!.id);
    expect(storedNames()).toEqual([]);
  });

  it('keeps the files of two windows, and a removal in one deletes only that file', async () => {
    const id = draftIdFor(KEY);
    vi.resetModules();
    const otherStore = await import('../composerStore');
    const otherDraft = await import('../firstMessageDraft');
    try {
      expect(otherDraft.draftIdFor(KEY)).toBe(id);
      await finish(add(id, 'first.md'), '/draft/first.md');
      await finish(add(id, 'second.md', otherStore.useComposerStore), '/draft/second.md');
      expect(storedNames()).toEqual(['first.md', 'second.md']);

      const [first] = getConversationAttachments(slice(id));
      useComposerStore.getState().removeAttachment(slice(id), first!.id);
      expect(storedNames()).toEqual(['second.md']);

      // The other window still shows its own file; a later file there must not bring the first one back.
      await finish(add(id, 'third.md', otherStore.useComposerStore), '/draft/third.md');
      expect(storedNames()).toEqual(['second.md', 'third.md']);
    } finally {
      otherDraft.resetFirstMessageDrafts();
      otherStore.resetComposerStore();
    }
  });
});

describe('forgetting a first message', () => {
  it('leaves nothing behind when the editor unmounts afterwards', async () => {
    const id = draftIdFor(KEY);
    const view = render(createElement(Box));
    await act(async () => getComposerRestoreTarget(KEY)!.setText('typed'));
    await finish(add(id, 'notes.md'), '/draft/notes.md');

    act(() => forgetFirstMessageDraft(KEY));
    view.unmount();

    expect(loadDraft(KEY)).toBe('');
    expect(localStorage.getItem(STORED)).toBeNull();
    expect(getConversationAttachments(slice(id))).toEqual([]);
    expect(hasFirstMessageDraft(KEY)).toBe(false);
    expect(draftIdFor(KEY)).not.toBe(id);
  });

  it('can forget the text alone', async () => {
    const id = draftIdFor(KEY);
    const view = render(createElement(Box));
    await act(async () => getComposerRestoreTarget(KEY)!.setText('typed'));
    await finish(add(id, 'notes.md'), '/draft/notes.md');

    act(() => forgetDraftText(KEY));
    view.unmount();
    expect(loadDraft(KEY)).toBe('');
    expect(storedNames()).toEqual(['notes.md']);
    expect(draftIdFor(KEY)).toBe(id);
  });
});

describe('hasFirstMessageDraft', () => {
  it('sees text that the editor has not saved yet', async () => {
    vi.useFakeTimers();
    render(createElement(Box));
    await act(async () => getComposerRestoreTarget(KEY)!.setText('just typed'));
    expect(loadDraft(KEY)).toBe('');
    expect(hasFirstMessageDraft(KEY)).toBe(true);
  });

  it('sees saved text, a file that still uploads, and a stored file', async () => {
    expect(hasFirstMessageDraft(KEY)).toBe(false);
    saveDraft(KEY, 'saved');
    expect(hasFirstMessageDraft(KEY)).toBe(true);
    saveDraft(KEY, '');

    const id = draftIdFor(KEY);
    expect(hasFirstMessageDraft(KEY)).toBe(false);
    const xhr = add(id, 'notes.md');
    expect(hasFirstMessageDraft(KEY)).toBe(true);
    await finish(xhr, '/draft/notes.md');
    reload();
    expect(hasFirstMessageDraft(KEY)).toBe(true);
  });
});

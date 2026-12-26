import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDraft, saveDraft } from '../../../lib/composerDraft';
import {
  getConversationAttachments,
  registerComposerRestoreTarget,
  resetComposerStore,
  useComposerStore,
  type PendingAttachment,
} from '../../../lib/composerStore';
import { FakeUploadXhr } from '../../../test-utils/fakeUploadXhr';
import { ComposerUploadNotice } from '../ComposerUploadNotice';
import { cancelUploadWait, keepUnsentText, UPLOAD_FAILED_TOAST, uploadsBeforeSend, waitForUploads } from '../uploadsBeforeSend';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError } }));

const CONV = 'wait-conv';
const xhrs = () => FakeUploadXhr.instances;
const waiting = () => useComposerStore.getState().byConversation[CONV]?.waitingForUploads ?? false;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function attach(...names: string[]): void {
  useComposerStore.getState().enqueueAttachments(CONV, names.map((name) => new File(['x'], name, { type: 'text/plain' })));
}

/** Starts a wait and records its outcome, so an open wait can be observed too. */
function wait() {
  const result: { outcome?: string } = {};
  void waitForUploads(CONV).then((outcome) => { result.outcome = outcome; });
  return result;
}

beforeEach(() => {
  resetComposerStore();
  toastError.mockClear();
  localStorage.clear();
  FakeUploadXhr.instances = [];
  vi.stubGlobal('XMLHttpRequest', FakeUploadXhr);
});

afterEach(() => {
  cancelUploadWait(CONV);
  cleanup();
  resetComposerStore();
  vi.unstubAllGlobals();
});

describe('waitForUploads', () => {
  it("resolves 'ready' once every upload has finished", async () => {
    attach('a.txt', 'b.txt');
    const result = wait();
    expect(waiting()).toBe(true);
    xhrs()[0]!.respond(200, '{"path":"/tmp/a.txt"}');
    await flush();
    expect(result.outcome).toBeUndefined();
    xhrs()[1]!.respond(200, '{"path":"/tmp/b.txt"}');
    await flush();
    expect(result.outcome).toBe('ready');
    expect(waiting()).toBe(false);
  });

  it("resolves 'failed' as soon as one upload fails", async () => {
    attach('a.txt', 'b.txt');
    const result = wait();
    xhrs()[1]!.respond(400, '{"error":"no"}');
    await flush();
    expect(result.outcome).toBe('failed');
    expect(waiting()).toBe(false);
  });

  it("resolves 'cancelled' and leaves the upload running", async () => {
    attach('a.txt');
    const result = wait();
    cancelUploadWait(CONV);
    await flush();
    expect(result.outcome).toBe('cancelled');
    expect(waiting()).toBe(false);
    expect(xhrs()[0]!.aborted).toBe(false);
  });

  it("answers a second wait with 'cancelled' and keeps the first", async () => {
    attach('a.txt');
    const first = wait();
    await expect(waitForUploads(CONV)).resolves.toBe('cancelled');
    expect(waiting()).toBe(true);
    xhrs()[0]!.respond(200, '{"path":"/tmp/a.txt"}');
    await flush();
    expect(first.outcome).toBe('ready');
  });

  it("resolves 'ready' when the last pending card is removed", async () => {
    attach('a.txt');
    const result = wait();
    useComposerStore.getState().removeAttachment(CONV, getConversationAttachments(CONV)[0]!.id);
    await flush();
    expect(result.outcome).toBe('ready');
    expect(useComposerStore.getState().byConversation[CONV]).toBeUndefined();
  });
});

describe('uploadsBeforeSend', () => {
  it("sends after the uploads and says why when it doesn't", async () => {
    attach('a.txt');
    const sent = uploadsBeforeSend(CONV);
    xhrs()[0]!.respond(200, '{"path":"/tmp/a.txt"}');
    await expect(sent).resolves.toBe('send');
    expect(toastError).not.toHaveBeenCalled();

    attach('b.txt');
    const blocked = uploadsBeforeSend(CONV);
    xhrs()[1]!.respond(400, '{"error":"no"}');
    await expect(blocked).resolves.toBe('blocked');
    expect(toastError).toHaveBeenCalledWith(UPLOAD_FAILED_TOAST);
  });

  it('does not start a wait when a card has already failed', async () => {
    attach('a.txt', 'b.txt');
    xhrs()[0]!.respond(400, '{"error":"no"}');
    await flush();
    const blocked = uploadsBeforeSend(CONV);
    expect(waiting()).toBe(false);
    await expect(blocked).resolves.toBe('blocked');
  });

  it('is silent when the user cancels', async () => {
    attach('a.txt');
    const blocked = uploadsBeforeSend(CONV);
    cancelUploadWait(CONV);
    await expect(blocked).resolves.toBe('blocked');
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe('keepUnsentText', () => {
  it('adds the text to the mounted composer', () => {
    const setText = vi.fn();
    registerComposerRestoreTarget(CONV, { isEmpty: () => false, getText: () => 'typed', setText, focusEnd: vi.fn() });
    keepUnsentText(CONV, 'spoken');
    expect(setText).toHaveBeenCalledWith('typed\nspoken');
    expect(loadDraft(CONV)).toBe('');
  });

  it('adds the text to the saved draft when no composer is mounted', () => {
    saveDraft(CONV, 'typed');
    keepUnsentText(CONV, 'spoken');
    expect(loadDraft(CONV)).toBe('typed\nspoken');
  });
});

describe('ComposerUploadNotice', () => {
  const card = (state: Partial<PendingAttachment>): PendingAttachment => ({
    id: crypto.randomUUID(), conversationName: CONV, kind: 'file', file: new File(['x'], 'a.txt'),
    previewUrl: null, serverPath: null, error: null, ...state,
  });
  const running = card({});
  const failed = card({ error: 'The server answered 500' });
  const done = card({ serverPath: '/tmp/a.txt' });

  function show(attachments: PendingAttachment[], state: { waiting?: boolean; canSendWithout?: boolean } = {}) {
    const onCancelWait = vi.fn();
    const onSendWithout = vi.fn();
    render(
      <ComposerUploadNotice
        attachments={attachments}
        waiting={state.waiting ?? false}
        canSendWithout={state.canSendWithout ?? true}
        onCancelWait={onCancelWait}
        onSendWithout={onSendWithout}
      />,
    );
    return { onCancelWait, onSendWithout };
  }

  it('says how many uploads a waiting send needs, and offers Cancel', () => {
    const { onCancelWait } = show([running, done], { waiting: true });
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for 1 upload, then sending');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel sending' }));
    expect(onCancelWait).toHaveBeenCalledTimes(1);
    cleanup();
    show([running, card({})], { waiting: true });
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for 2 uploads, then sending');
  });

  it('offers to send without the failed attachments', () => {
    const { onSendWithout } = show([failed, done]);
    expect(screen.getByRole('status')).toHaveTextContent("1 attachment didn't upload.");
    fireEvent.click(screen.getByRole('button', { name: 'Send without it' }));
    expect(onSendWithout).toHaveBeenCalledTimes(1);
    cleanup();
    show([failed, card({ error: 'x' })]);
    expect(screen.getByRole('status')).toHaveTextContent("2 attachments didn't upload.");
    expect(screen.getByRole('button', { name: 'Send without them' })).toBeInTheDocument();
  });

  it('shows nothing otherwise', () => {
    show([failed], { canSendWithout: false });
    show([running, done]);
    show([]);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

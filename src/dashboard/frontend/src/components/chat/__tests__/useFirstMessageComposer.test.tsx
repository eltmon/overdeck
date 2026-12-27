/** PAN-7493 WI-3: what a first-message box submits, with the real editor and the real upload queue. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeUploadXhr } from '../../../test-utils/fakeUploadXhr';
import { getComposerRestoreTarget, resetComposerStore } from '../../../lib/composerStore';
import { draftIdFor, resetFirstMessageDrafts } from '../../../lib/firstMessageDraft';
import type { Harness } from '../../shared/ModelPicker';
import { ComposerBody } from '../ComposerBody';
import { useFirstMessageComposer, type FirstMessageRequest } from '../useFirstMessageComposer';

const { toastError, voice } = vi.hoisted(() => ({
  toastError: vi.fn(),
  voice: { onSendDirect: null as null | ((text: string) => void) },
}));
vi.mock('sonner', () => ({ toast: { error: toastError, warning: vi.fn(), success: vi.fn() } }));
vi.mock('../VoiceWidget', () => ({
  VoiceWidget: ({ onSendDirect }: { onSendDirect: (text: string) => void }) => {
    voice.onSendDirect = onSendDirect;
    return null;
  },
}));

const KEY = 'project-home:demo';
const submitted: FirstMessageRequest[] = [];

function Box({ onSubmit = (request) => { submitted.push(request); }, busy = false, harness = 'claude-code' }: {
  onSubmit?: (request: FirstMessageRequest) => void; busy?: boolean; harness?: Harness;
}) {
  const composer = useFirstMessageComposer({ draftKey: KEY, model: 'claude-opus-4-6', harness, projectKey: undefined, busy, onSubmit });
  return (
    <>
      <ComposerBody
        body={composer.body}
        editor={{ ...composer.editor, contentEditableTestId: 'editor' }}
        className="card"
        attachInputTestId="attach"
        canSendWithout={!composer.nothingToSend}
        onSendWithout={composer.submit}
        voice={composer.voice}
        toolbar={<>
          <button type="button" onClick={() => composer.body.setVoiceOpen(true)}>Mic</button>
          <button type="button" disabled={composer.sendDisabled} onClick={() => composer.submit()}>Send</button>
        </>}
      />
      <p data-testid="state">{`${composer.text}|${composer.fileCount}|${composer.nothingToSend}`}</p>
      {composer.error && <p role="alert">{composer.error}</p>}
    </>
  );
}

const editor = () => screen.getByTestId('editor');
const state = () => screen.getByTestId('state').textContent;
const write = (text: string) => act(async () => getComposerRestoreTarget(KEY)!.setText(text));
const enter = () => act(async () => { fireEvent.keyDown(editor(), { key: 'Enter' }); });
const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
async function attach(name = 'shot.png'): Promise<FakeUploadXhr> {
  await act(async () => {
    fireEvent.change(screen.getByTestId('attach'), { target: { files: [new File(['x'], name, { type: 'image/png' })] } });
  });
  return FakeUploadXhr.instances.at(-1)!;
}
const upload = (xhr: FakeUploadXhr, path = '/draft/shot.png') => act(async () => xhr.respond(200, JSON.stringify({ path })));

beforeEach(() => {
  submitted.length = 0;
  toastError.mockClear();
  localStorage.clear();
  FakeUploadXhr.instances = [];
  vi.stubGlobal('XMLHttpRequest', FakeUploadXhr);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
});
afterEach(() => {
  cleanup();
  resetFirstMessageDrafts();
  resetComposerStore();
  vi.unstubAllGlobals();
});

describe('useFirstMessageComposer', () => {
  it('submits the text, and an empty request without any', async () => {
    render(<Box />);
    await enter();
    await write('fix the build');
    await enter();
    expect(submitted).toEqual([{}, { message: 'fix the build' }]);
  });

  it('submits a picture without a message', async () => {
    render(<Box />);
    await upload(await attach());
    expect(state()).toBe('|1|false');
    await enter();
    expect(submitted).toEqual([{ attachments: ['/draft/shot.png'], draftId: draftIdFor(KEY) }]);
  });

  it('waits for a running upload, locked, and then submits once through the newest onSubmit', async () => {
    const first = vi.fn();
    const newest = vi.fn();
    const view = render(<Box onSubmit={first} />);
    const xhr = await attach();
    await write('look');
    await enter();
    await enter();
    expect(editor()).toHaveAttribute('contenteditable', 'false');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for 1 upload, then sending');

    view.rerender(<Box onSubmit={newest} />);
    await upload(xhr);
    expect(first).not.toHaveBeenCalled();
    expect(newest.mock.calls).toEqual([[{ message: 'look', attachments: ['/draft/shot.png'], draftId: draftIdFor(KEY) }]]);
  });

  it('ends the wait on Cancel and on unmount, and keeps the text', async () => {
    const view = render(<Box />);
    const xhr = await attach();
    await write('look');
    await enter();
    await click('Cancel sending');
    expect(editor()).toHaveTextContent('look');
    expect(editor()).toHaveAttribute('contenteditable', 'true');

    await enter();
    view.unmount();
    await upload(xhr);
    expect(submitted).toEqual([]);
  });

  it('sends nothing when an upload fails, and sends without the file when asked', async () => {
    render(<Box />);
    const xhr = await attach();
    await write('look');
    await enter();
    await act(async () => xhr.respond(400, '{"error":"no"}'));
    expect(submitted).toEqual([]);
    expect(toastError).toHaveBeenCalledTimes(1);
    await click('Send without it');
    expect(submitted).toEqual([{ message: 'look' }]);
  });

  it('returns a /pan command, and refuses a command that needs an open conversation', async () => {
    render(<Box />);
    await write('/pan status');
    await enter();
    expect(submitted).toEqual([{ command: '/pan status' }]);

    await write('/handoff now');
    await enter();
    expect(screen.getByRole('alert')).toHaveTextContent('/handoff works only inside a conversation that is already open.');
    expect(submitted).toHaveLength(1);

    await write('plain');
    await enter();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('adds a spoken message to the typed text and submits both', async () => {
    render(<Box />);
    await write('typed');
    await click('Mic');
    await act(async () => voice.onSendDirect!('spoken'));
    expect(submitted).toEqual([{ message: 'typed\nspoken' }]);
  });

  it('is locked but keeps the focus while the host is busy', async () => {
    const view = render(<Box />);
    editor().focus();
    view.rerender(<Box busy />);
    expect(editor()).toHaveAttribute('contenteditable', 'false');
    expect(document.activeElement).toBe(editor());
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('brings the text and the file back after a reload, and holds Send until the file is there', async () => {
    const before = render(<Box />);
    await write('kept');
    await upload(await attach());
    before.unmount();
    resetFirstMessageDrafts();
    resetComposerStore();

    let answer = (_response: Response) => {};
    vi.mocked(fetch).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    render(<Box />);
    expect(editor()).toHaveTextContent('kept');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await enter();
    expect(submitted).toEqual([]);

    await act(async () => answer(new Response('bytes')));
    expect(screen.getByAltText('shot.png')).toBeInTheDocument();
    await enter();
    expect(submitted).toEqual([{ message: 'kept', attachments: ['/draft/shot.png'], draftId: draftIdFor(KEY) }]);
  });
});

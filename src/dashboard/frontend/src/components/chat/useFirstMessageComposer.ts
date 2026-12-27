/**
 * PAN-7493 (WI-3): the first message of a conversation that does not exist yet,
 * as the project page box and the New conversation dialog write it. The text and
 * files are one stored draft per key (`lib/firstMessageDraft.ts`). Sending follows
 * the start page's plan (`planHomeSend`): it waits for running uploads, refuses a
 * command that needs an open conversation, and hands a `/pan` command back.
 * The host makes the request and forgets the draft once it worked.
 *
 * `draftKey` must not change while the hook is mounted; give the host a React key.
 */
import { useEffect, useRef, useState } from 'react';
import { $getRoot, type LexicalEditor } from 'lexical';
import { HOME_DRAFT_KEY_PREFIX } from '../../lib/attachmentEndpoint';
import { loadDraft } from '../../lib/composerDraft';
import { getConversationAttachments } from '../../lib/composerStore';
import { isUploadPending } from '../../lib/composerUploads';
import { draftIdFor, hasFilesToRestore, restoreDraftFiles } from '../../lib/firstMessageDraft';
import { homeSkillMenuChrome } from '../home/HomeSkillMenuChrome';
import { planHomeSend } from '../home/homeSendPlan';
import { loadRecentSkills, rememberSkill } from '../home/homeSkills';
import type { Harness } from '../shared/ModelPicker';
import type { ComposerPromptEditorProps } from './ComposerPromptEditor';
import { cancelUploadWait, uploadsBeforeSend } from './uploadsBeforeSend';
import { useComposerBody } from './useComposerBody';
import { useComposerRestoreTarget } from './useComposerRestoreTarget';

/** What to create. Empty: a conversation without a first message. */
export interface FirstMessageRequest {
  message?: string;
  attachments?: string[];
  draftId?: string;
  /** A `/pan` command for the new conversation's composer; never with the other fields. */
  command?: string;
}

export interface UseFirstMessageComposerInput {
  draftKey: string;
  model: string;
  harness: Harness;
  /** Scopes the `@` files and the skills; undefined offers no files and the skills turned on everywhere. */
  projectKey: string | undefined;
  /** The project's name in the skill menu; its key without one. */
  projectLabel?: string;
  /** The conversation is being created. */
  busy: boolean;
  onSubmit: (request: FirstMessageRequest) => void;
}

export function useFirstMessageComposer({
  draftKey, model, harness, projectKey, projectLabel, busy, onSubmit,
}: UseFirstMessageComposerInput) {
  const editorRef = useRef<LexicalEditor | null>(null);
  const [draftId] = useState(() => draftIdFor(draftKey));
  const storeKey = `${HOME_DRAFT_KEY_PREFIX}${draftId}`;
  const [text, setText] = useState(() => loadDraft(draftKey));
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [recentSkills, setRecentSkills] = useState(loadRecentSkills);
  const [restoring, setRestoring] = useState(() => hasFilesToRestore(draftKey));
  const body = useComposerBody({ storeKey, model, pasteBlocked: busy, dropBlocked: busy, editorRef, setText });
  useComposerRestoreTarget(editorRef, draftKey);

  // A submit can wait for uploads; the model, the project and the host's callback can change meanwhile.
  const latest = useRef({ busy, restoring, harness, picked, onSubmit });
  useEffect(() => {
    latest.current = { busy, restoring, harness, picked, onSubmit };
  });

  useEffect(() => {
    let mounted = true;
    void restoreDraftFiles(draftKey).then(() => {
      if (mounted) setRestoring(false);
    });
    return () => { mounted = false; };
  }, [draftKey]);

  // A send opens the new conversation, so closing the box ends the wait. The uploads go on.
  useEffect(() => () => cancelUploadWait(storeKey), [storeKey]);

  const run = async (): Promise<void> => {
    const now = latest.current;
    if (now.busy || now.restoring) return;
    let raw = '';
    editorRef.current?.read(() => { raw = $getRoot().getTextContent(); });
    const attachments = getConversationAttachments(storeKey);
    const plan = planHomeSend({
      route: 'conversation',
      text: raw,
      sendMode: 'normally',
      uploaded: attachments.flatMap((attachment) => (attachment.serverPath ? [attachment.serverPath] : [])),
      uploading: attachments.filter(isUploadPending).length,
      failed: attachments.filter((attachment) => attachment.error).length,
      harness: now.harness,
      picked: now.picked,
      draftId,
    });
    setError(plan.kind === 'refuse' ? plan.error : null);
    if (plan.kind === 'uploads') {
      // Then plan again: voice text can have joined the text although typing was locked.
      if ((await uploadsBeforeSend(storeKey)) === 'send') await run();
    } else if (plan.kind === 'noop') {
      now.onSubmit({});
    } else if (plan.kind === 'create') {
      const { message, attachments: paths, draftId: folder } = plan.body;
      now.onSubmit({
        ...(message ? { message } : {}),
        ...(paths ? { attachments: paths, draftId: folder } : {}),
        ...(plan.then === 'handoff-command' ? { command: plan.command } : {}),
      });
    }
  };
  /** Sends what the box holds now. */
  const submit = () => void run();

  const onSkillInserted = (name: string) => {
    setPicked((current) => (current.includes(name) ? current : [...current, name]));
    setRecentSkills(rememberSkill(name));
  };

  const editor: Omit<ComposerPromptEditorProps, 'onPaste'> = {
    conversationName: draftKey,
    harness,
    excludeConversationOnlyCommands: true,
    skillContext: projectKey ? { projectKey } : { global: true },
    skillRecents: recentSkills,
    onSkillInserted,
    menuChrome: homeSkillMenuChrome(projectLabel ?? projectKey),
    fileRootId: projectKey ? `project:${projectKey}` : null,
    // Never `disabled`: a locked editor keeps the focus.
    locked: busy || body.waiting,
    onCommandKeyDown: submit,
    editorRef,
    onChange: setText,
  };

  return {
    body,
    editor,
    text,
    fileCount: body.pendingAttachments.length,
    // A failed file is not something to send; one that still uploads is.
    nothingToSend: !text.trim() && !body.pendingAttachments.some((attachment) => !attachment.error),
    sendDisabled: busy || body.waiting || restoring,
    error,
    submit,
    voice: {
      // Into the box first: the typed text goes along, and a refused or failed send loses nothing.
      onSendDirect: (spoken: string) => {
        if (!spoken.trim()) return;
        body.insertVoiceText(spoken);
        submit();
      },
    },
  };
}

/**
 * PAN-4280 (WI-9) / PAN-6032 — the Home composer, mounted on both Simple and
 * Advanced Home. It is the conversation composer's card adapted for Home: a
 * `ComposerPromptEditor` (draft key `home-composer`, no `/` commands, `@`
 * files only inside a project) over a toolbar with the project chip, model
 * and Thinking pickers, and a split send button. Enter starts a conversation,
 * Ctrl/Cmd+Enter runs the text in a terminal, Ctrl/Cmd+Shift+Enter asks Codex
 * when it is installed, and the send menu also offers "Talk it through first".
 * None of them need a project. A successful send empties the editor and its
 * draft before leaving Home; an error keeps the text for a retry.
 * PAN-6168: the toolbar is one row at sm and up; Send mode and Thinking
 * switch to compact labels as the card narrows, then the model label
 * truncates.
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertCircle, Mic, MicOff, Plus } from 'lucide-react';
import { $createParagraphNode, $createTextNode, $getRoot, $getSelection, $isRangeSelection, type LexicalEditor } from 'lexical';

import { useSendOutage } from '../chat/ComposerOutageLine';
import { ComposerPromptEditor } from '../chat/ComposerPromptEditor';
import { ComposerAttachmentStrip } from '../chat/ComposerAttachmentStrip';
import { ComposerUploadNotice } from '../chat/ComposerUploadNotice';
import { cancelUploadWait, uploadsBeforeSend } from '../chat/uploadsBeforeSend';
import { openImageLightbox } from '../chat/ImageLightbox';
import { useComposerAttachments } from '../chat/useComposerAttachments';
import { getAttachmentAccept, getConversationAttachments, useComposerStore, useWaitingForUploads } from '../../lib/composerStore';
import { isUploadPending } from '../../lib/composerUploads';
import { HOME_DRAFT_KEY_PREFIX } from '../../lib/attachmentEndpoint';
import { planHomeSend, type HomeCreateBody } from './homeSendPlan';
import { loadRecentSkills, pickedInText, rememberSkill } from './homeSkills';
import { skillMentionInsert } from '../chat/composerTriggers';
import { getHarnessBehavior, harnessSupportsScheduledMessages } from '@overdeck/contracts';
import { SendModeMenu, type DeliverAs } from '../chat/SendModeMenu';
import { homeSkillMenuChrome } from './HomeSkillMenuChrome';
import { SkillOffWarning } from './SkillOffWarning';
import { useHomeSkillStates } from './useHomeSkillStates';
import { VoiceWidget } from '../chat/VoiceWidget';
import { clearDraft, loadDraft, saveDraft } from '../../lib/composerDraft';
import { writePendingComposerCommand } from '../../lib/pendingComposerCommand';
import { rememberFirstMessage } from '../../lib/firstMessage';
import { HOME_TALK_LINK, homeEditorHint, homeSendRoutes, homeWhere, type HomeRouteId } from './homeComposerIntents';
import { useTypeToFocus } from './useTypeToFocus';
import { useHomeComposerSeed } from './homeComposerSeed';
import { HomeComposerProjectChip } from './HomeComposerProjectChip';
import { HomeSendButton } from './HomeSendButton';
import { writePendingTerminal } from './pendingTerminal';
import { ModelPicker, MODEL_EFFORT_SUPPORT, type Harness } from '../chat/ModelPicker';
import { EffortPicker, loadStoredEffort, type EffortLevel } from '../chat/EffortPicker';
import { pickerEffortLevels } from '../shared/ModelPicker';
import { ensureDefaultConversationModel, getDefaultConversationModel } from '../chat/defaultConversationModel';
import { fetchRegisteredProjects, type RegisteredProject } from '../CommandDeck/UnknownProjectState';
import { NO_PROJECT_KEY } from '../CommandDeck/projectsData';
import type { UiMode } from '../../lib/simple/uiMode';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { FallbackModelNotice } from '../chat/FallbackModelNotice';

/** The prompt editor's draft key on Home: its draft lives in `conv-draft:home-composer`. */
const HOME_DRAFT_KEY = 'home-composer';

const TALK_PROJECT_STORAGE_KEY = 'overdeck:talk-project';

interface ConversationSpawn {
  name: string;
  /** PAN-6034: the draft attachments' paths after the create moved them. */
  attachments?: string[];
  createdAt?: string;
}

/**
 * PAN-6034 FR-14: "when the limit resets" — the new conversation holds its first
 * message on the server. The message is composed like the conversation
 * composer's: the moved attachments' `@` lines, then the text. If the schedule
 * fails, the text becomes the conversation's composer draft, so nothing is lost.
 */
async function scheduleFirstMessage(conv: ConversationSpawn, text: string): Promise<void> {
  const composed = [(conv.attachments ?? []).map((path) => `@${path}`).join('\n'), text].filter(Boolean).join('\n');
  const res = await fetch(`/api/conversations/${encodeURIComponent(conv.name)}/scheduled-messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: composed }),
  }).catch(() => null);
  if (!res?.ok) saveDraft(conv.name, composed);
}

function initialProjectKey(projects: RegisteredProject[]): string | undefined {
  try {
    const remembered = localStorage.getItem(TALK_PROJECT_STORAGE_KEY);
    if (remembered && projects.some((p) => p.key === remembered)) return remembered;
  } catch { /* ignore */ }
  return projects[0]?.key;
}

function isOtherInputFocused(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (!active) return false;
  if (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT') return true;
  return active instanceof HTMLElement && active.isContentEditable;
}

export interface HomeComposerProps {
  mode: UiMode;
}

export function HomeComposer({ mode }: HomeComposerProps) {
  const editorRef = useRef<LexicalEditor | null>(null);
  // PAN-6034: the draft's attachment slice; a fresh id after each successful send.
  const [draftId, setDraftId] = useState(() => crypto.randomUUID());
  const attachmentKey = `${HOME_DRAFT_KEY_PREFIX}${draftId}`;
  const consumeAttachments = useComposerStore((state) => state.consumeAttachments);
  // PAN-7160: Send was pressed and waits for uploads. Leaving Home ends the wait: a send
  // navigates to the new conversation and would pull the user off the page they went to.
  const waitingForUploads = useWaitingForUploads(attachmentKey);
  useEffect(() => () => cancelUploadWait(attachmentKey), [attachmentKey]);
  // PAN-6034 FR-9: skills picked from a menu in this draft.
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState(() => loadDraft(HOME_DRAFT_KEY));
  const [autoFocus] = useState(() => !isOtherInputFocused());
  useTypeToFocus((char) => {
    if (char === ']') return false; // Leave the activity feed shortcut to the app registry.
    if (waitingForUploads) return true; // The message box is locked: drop the key, as the editor does.
    const editor = editorRef.current;
    if (!editor) return false;
    editor.update(() => {
      $getRoot().selectEnd();
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.insertText(char);
    });
    editor.focus();
    return true;
  });
  useEffect(() => {
    // Checked again: a search box (PAN-7374) can take the focus after the render.
    if (autoFocus && !isOtherInputFocused()) editorRef.current?.focus();
  }, [autoFocus]);

  // PAN-6033 (C-1): a "Things to try" chip puts its text in the editor,
  // replacing what is there, and focuses it.
  const seed = useHomeComposerSeed((s) => s.seed);
  useEffect(() => {
    const editor = editorRef.current;
    if (!seed || !editor) return;
    cancelUploadWait(attachmentKey); // The chip replaces the text that waited.
    editor.update(() => {
      const root = $getRoot();
      root.clear();
      root.append($createParagraphNode().append($createTextNode(seed.text)));
    });
    setText(seed.text);
    editor.focus();
    useHomeComposerSeed.getState().clear();
  }, [seed, attachmentKey]);

  const [model, setModel] = useState(getDefaultConversationModel);
  const [harness, setHarness] = useState<Harness>();
  const [effort, setEffort] = useState<EffortLevel>(loadStoredEffort);
  useEffect(() => {
    void ensureDefaultConversationModel().then(() => {
      const preferred = getDefaultConversationModel();
      if (preferred) setModel(preferred);
    });
  }, []);

  const projectsQuery = useQuery({
    queryKey: ['registered-projects'],
    queryFn: fetchRegisteredProjects,
    staleTime: 60_000,
  });
  const projects = projectsQuery.data ?? [];
  // undefined = no explicit choice yet (fall back to the remembered/first
  // project); null = the user explicitly chose "no project".
  const [projectChoice, setProjectChoice] = useState<string | null | undefined>(undefined);
  const projectKey = projectChoice === undefined ? initialProjectKey(projects) : (projectChoice ?? undefined);
  const selectedProject = projectKey ? projects.find((p) => p.key === projectKey) : undefined;
  const selectedProjectLabel = projectKey ? (selectedProject?.name ?? projectKey) : undefined;

  const prerequisitesQuery = useQuery({
    queryKey: ['prerequisites'],
    queryFn: async () => {
      const res = await fetch('/api/prerequisites');
      if (!res.ok) throw new Error('Failed to fetch prerequisites');
      return res.json() as Promise<{ checks: { id: string; found: boolean }[] }>;
    },
    staleTime: 5 * 60_000,
    retry: false,
  });
  const codexAvailable = prerequisitesQuery.data?.checks?.find((c) => c.id === 'codex')?.found === true;


  const effortLevels = model
    ? (pickerEffortLevels(model) ?? MODEL_EFFORT_SUPPORT[model as keyof typeof MODEL_EFFORT_SUPPORT])
    : undefined;

  const rememberProjectChoice = (key: string | undefined) => {
    try {
      if (key) localStorage.setItem(TALK_PROJECT_STORAGE_KEY, key);
      else localStorage.removeItem(TALK_PROJECT_STORAGE_KEY);
    } catch { /* ignore */ }
  };

  // FR-10: the prompt editor re-saves its latest text on pagehide and unmount,
  // so empty the editor first, synchronously, then drop the draft.
  const clearComposer = () => {
    editorRef.current?.update(() => { $getRoot().clear(); }, { discrete: true });
    clearDraft(HOME_DRAFT_KEY);
    setText('');
  };

  const spawn = useMutation({
    mutationFn: async (params: { body: HomeCreateBody; command?: string; scheduleText?: string }): Promise<ConversationSpawn> => {
      const res = await fetch('/api/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          ...params.body,
          ...(projectKey ? { projectKey } : {}),
          ...(effortLevels?.length !== 0 ? { effort } : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(err.error || `Failed to start the conversation (${res.status})`);
      }
      const conv = await res.json() as ConversationSpawn;
      if (params.scheduleText !== undefined) await scheduleFirstMessage(conv, params.scheduleText);
      return conv;
    },
    onSuccess: (conv, params) => {
      rememberProjectChoice(projectKey);
      // FR-2: a /pan command waits in the new conversation's composer and runs once its session is alive.
      if (params.command !== undefined) {
        saveDraft(conv.name, params.command);
        writePendingComposerCommand({ conversationName: conv.name, command: params.command });
      }
      // PAN-7143: keep the first message in the browser until the transcript has it. A /pan
      // command waits as the composer draft and a scheduled message as a scheduled row.
      if (params.command === undefined && params.scheduleText === undefined) {
        rememberFirstMessage(conv, { text: params.body.message, attachments: params.body.attachments });
      }
      // The create moved the draft's files into the conversation; start a fresh draft.
      consumeAttachments(attachmentKey);
      setDraftId(crypto.randomUUID());
      setPicked([]);
      clearComposer();
      window.location.assign(`/conv/${encodeURIComponent(conv.name)}`);
    },
  });

  const busy = spawn.isPending || waitingForUploads;
  const outage = useSendOutage();

  // PAN-6034 FR-3: attachments upload at once to the draft routes, before any conversation exists.
  const {
    pendingAttachments,
    fileInputRef,
    handleAttachClick,
    handleFileInputChange,
    removePendingAttachment,
    retryPendingAttachment,
    handlePaste,
    handleDrop,
    handleDragOver,
  } = useComposerAttachments({ storeKey: attachmentKey, model, pasteBlocked: busy, dropBlocked: busy, editorRef });
  // A failed attachment is not something to send; one that still uploads is.
  const nothingToSend = !text.trim() && !pendingAttachments.some((attachment) => !attachment.error);

  // FR-9, FR-10: picked skills still in the text, in the selected harness's form.
  const skillForm = getHarnessBehavior(harness ?? 'claude-code').capabilities.skillMention;
  const pickedInUse = pickedInText(picked, text);
  const skillStates = useHomeSkillStates(projectKey, pickedInUse.length > 0);

  // PAN-6034 FR-13: Send mode, only for a harness whose new conversations can schedule.
  const [sendMode, setSendMode] = useState<DeliverAs>('auto');
  const scheduleAvailable = harnessSupportsScheduledMessages(harness ?? 'claude-code');
  const effectiveSendMode: DeliverAs = scheduleAvailable ? sendMode : 'auto';
  const handleHarnessChange = (next: Harness | undefined) => {
    setHarness(next);
    if (!harnessSupportsScheduledMessages(next ?? 'claude-code')) setSendMode('auto');
  };
  const runsSkills = skillForm ? pickedInUse.map((name) => skillMentionInsert(name, skillForm).trimEnd()).join(' ') : '';
  const routes = homeSendRoutes({
    where: homeWhere(selectedProjectLabel),
    codexAvailable,
    harness,
    attachments: pendingAttachments.length,
    pickedSkills: pickedInUse,
    skillForm,
  });
  const terminalRoute = routes.find((r) => r.id === 'terminal');
  const codexRoute = routes.find((r) => r.id === 'codex');

  // PAN-6034 FR-6..FR-12: skills follow the project chip; menu picks are remembered as recents.
  const [recentSkills, setRecentSkills] = useState(loadRecentSkills);
  const handleSkillInserted = (name: string) => {
    setPicked((current) => (current.includes(name) ? current : [...current, name]));
    setRecentSkills(rememberSkill(name));
  };

  // FR-11: a hand-off that could not be stored keeps the text and says so.
  const [terminalError, setTerminalError] = useState<string | null>(null);
  // PAN-6034: a refusal from the send plan (FR-16, FR-17, FR-20), shown under the card.
  const [planError, setPlanError] = useState<string | null>(null);
  const openTerminal = (command: string) => {
    const deckKey = projectKey ?? NO_PROJECT_KEY;
    if (!writePendingTerminal({ deckKey, command })) {
      setTerminalError('Could not hand the command to a terminal: this browser blocked session storage.');
      return;
    }
    setTerminalError(null);
    clearComposer();
    window.location.assign(`/command-deck/${encodeURIComponent(deckKey)}`);
  };

  // PAN-6034: every send, the mic's direct send included, follows the send plan (WI-14).
  const sendText = async (id: HomeRouteId, raw: string): Promise<void> => {
    if (spawn.isPending) return;
    // Read the store: after an upload wait this runs again with the finished uploads.
    const attachments = getConversationAttachments(attachmentKey);
    const plan = planHomeSend({
      route: id,
      text: raw,
      sendMode: effectiveSendMode === 'when_limit_resets' ? 'when_limit_resets' : 'normally',
      uploaded: attachments.flatMap((attachment) => (attachment.serverPath ? [attachment.serverPath] : [])),
      uploading: attachments.filter(isUploadPending).length,
      failed: attachments.filter((attachment) => attachment.error).length,
      harness,
      picked,
      draftId,
    });
    if (plan.kind === 'noop') return;
    if (plan.kind === 'refuse') {
      setPlanError(plan.error);
      return;
    }
    setPlanError(null);
    if (plan.kind === 'uploads') {
      if ((await uploadsBeforeSend(attachmentKey)) === 'blocked') return;
      // Send what the box holds: typing was locked, but voice text can have joined it.
      let current = raw;
      editorRef.current?.read(() => { current = $getRoot().getTextContent(); });
      void sendText(id, current);
      return;
    }
    if (plan.kind === 'terminal') {
      openTerminal(plan.text);
      return;
    }
    if (!model) return;
    spawn.mutate({
      body: plan.body,
      ...(plan.then === 'handoff-command' ? { command: plan.command } : {}),
      ...(plan.then === 'schedule' ? { scheduleText: plan.scheduleText } : {}),
    });
  };
  const send = (id: HomeRouteId) => void sendText(id, text);

  // FR-12: the mic opens VoiceWidget in the card. "Edit" mode appends the
  // transcript to the editor, as ComposerFooter's insertVoiceText does.
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceState, setVoiceState] = useState({ isListening: false, error: null as string | null });
  const appendVoiceText = (voiceText: string) => {
    const trimmed = voiceText.trim();
    if (!trimmed) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.update(() => {
      const root = $getRoot();
      const existing = root.getTextContent().trim();
      root.clear();
      const paragraph = $createParagraphNode();
      paragraph.append($createTextNode([existing, trimmed].filter(Boolean).join(existing ? '\n' : '')));
      root.append(paragraph);
    });
    setText((existing) => [existing.trim(), trimmed].filter(Boolean).join(existing.trim() ? '\n' : ''));
    editor.focus();
  };

  return (
    <div>
      <FallbackModelNotice model={model} harness={harness} onModelChange={setModel} />
      <div className={`${styles.composerBox} ${styles.homeComposerCard}`} data-testid="home-composer-card" onDrop={handleDrop} onDragOver={handleDragOver}>
        <ComposerAttachmentStrip
          attachments={pendingAttachments}
          onOpenImage={(attachment) => openImageLightbox(attachment.previewUrl!, attachment.file.name)}
          onRemove={removePendingAttachment}
          onRetry={retryPendingAttachment}
        />
        <ComposerUploadNotice
          attachments={pendingAttachments}
          waiting={waitingForUploads}
          canSendWithout={!nothingToSend}
          onCancelWait={() => cancelUploadWait(attachmentKey)}
          onSendWithout={() => {
            for (const attachment of pendingAttachments) if (attachment.error) removePendingAttachment(attachment.id);
            send('conversation');
          }}
        />
        <ComposerPromptEditor
          conversationName={HOME_DRAFT_KEY}
          harness={harness}
          excludeConversationOnlyCommands
          skillContext={projectKey ? { projectKey } : { global: true }}
          skillRecents={recentSkills}
          onSkillInserted={handleSkillInserted}
          menuChrome={homeSkillMenuChrome(selectedProjectLabel)}
          fileRootId={projectKey ? `project:${projectKey}` : null}
          placeholder={homeEditorHint(Boolean(projectKey), harness)}
          disabled={busy}
          locked={waitingForUploads}
          onCommandKeyDown={(key) => send(key === 'Enter' ? 'conversation' : 'terminal')}
          onShiftCommandEnter={() => {
            if (codexAvailable) send('codex');
          }}
          editorRef={editorRef}
          onChange={setText}
          onPaste={handlePaste}
          contentEditableTestId="home-composer-input"
        />
        {/* PAN-6168: one row at sm and up. +, mic and Send never shrink and Send
            stays at the right end. As the card narrows, Send mode and then
            Thinking switch to compact labels (container queries on
            .homeComposerCard), then the model label truncates.
            Below 640 px (PAN-6032 NFR-3, PAN-5976) the toolbar takes three rows:
            the project chip, then the model icon, Thinking and Send mode, then
            + with the mic and Send at the right end. The model picker keeps only
            its icon and cost warning. */}
        <div className={`${styles.composerToolbar} flex-nowrap gap-y-1 max-sm:flex-wrap`} data-testid="home-composer-toolbar">
          <button
            className={styles.voiceToolbarButton}
            onClick={handleAttachClick}
            disabled={busy}
            type="button"
            title="Attach files"
            aria-label="Attach files"
          >
            <Plus size={16} />
          </button>
          <div className="min-w-0 max-sm:order-first max-sm:basis-full" data-testid="home-composer-project-slot">
            <HomeComposerProjectChip
              projects={projects}
              value={projectKey}
              onChange={(key) => setProjectChoice(key ?? null)}
              disabled={busy}
            />
          </div>
          <div className="flex min-w-0 flex-1 basis-0 items-center max-sm:order-first max-sm:basis-full" data-testid="home-composer-pickers">
            <div className="min-w-0 max-sm:[&_[class*=pickerLabel]]:hidden" data-testid="home-composer-model">
              <ModelPicker value={model} onChange={setModel} harness={harness} onHarnessChange={handleHarnessChange} followProviderDefault disabled={busy} />
            </div>
            <div className={`${styles.homeCollapsibleSlot} shrink-0 max-sm:shrink`} data-testid="home-composer-effort">
              <EffortPicker value={effort} onChange={setEffort} availableLevels={effortLevels} disabled={busy} collapsible />
            </div>
            {scheduleAvailable && (
              <div className={`${styles.homeCollapsibleSlot} shrink-0 max-sm:shrink`} data-testid="home-composer-send-mode">
                <SendModeMenu
                  value={effectiveSendMode}
                  onChange={setSendMode}
                  steerKind={getHarnessBehavior(harness ?? 'claude-code').steerKind}
                  sessionAlive={false}
                  scheduleAvailable
                  newConversation
                  collapsible
                />
              </div>
            )}
          </div>
          <div className="ml-auto flex shrink-0 items-center" data-testid="home-composer-actions">
            <button
              type="button"
              className={voiceOpen ? styles.voiceToolbarButtonActive : styles.voiceToolbarButton}
              onClick={() => setVoiceOpen((open) => !open)}
              disabled={busy}
              aria-label="Voice input"
              title={voiceState.error ? `Voice error: ${voiceState.error}` : 'Voice input'}
            >
              {voiceState.error ? <AlertCircle size={16} /> : voiceState.isListening ? <MicOff size={16} /> : <Mic size={16} />}
            </button>
            <HomeSendButton routes={routes} disabled={nothingToSend || busy} onSend={send} />
          </div>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={getAttachmentAccept()}
          onChange={handleFileInputChange}
          style={{ display: 'none' }}
          aria-hidden="true"
          data-testid="home-composer-attach-input"
        />
        {voiceOpen && (
          <VoiceWidget
            onInsert={appendVoiceText}
            onSendDirect={(voiceText) => {
              // The send will wait or be blocked: keep the spoken text in the box.
              if (pendingAttachments.some((attachment) => !attachment.serverPath)) appendVoiceText(voiceText);
              void sendText('conversation', voiceText);
            }}
            onStateChange={setVoiceState}
          />
        )}
      </div>
      {/* FR-6: the hint line names the Enter route and where it runs. */}
      <div className="relative mt-1.5 px-1 text-xs text-muted-foreground" data-testid="home-composer-hint">
        {/* PAN-7212: the hint keeps its room, so the outage text moves nothing. */}
        {outage && <p role="status" data-testid="composer-outage" className={`absolute inset-x-1 top-0 truncate ${outage.tone}`}>{outage.reason} · a conversation can&apos;t start now</p>}
        <div className={`flex flex-wrap items-center gap-x-3 ${outage ? 'invisible' : ''}`}>
          <span>
            <kbd className="mr-1">↵</kbd>starts a conversation{' '}
            {selectedProjectLabel ? (
              <b className="font-medium text-foreground">{homeWhere(selectedProjectLabel)}</b>
            ) : (
              homeWhere(undefined)
            )}
            {runsSkills && <> and runs {runsSkills}</>}
            {effectiveSendMode === 'when_limit_resets' && ' when the limit resets'}
          </span>
          {mode === 'advanced' && (
            <span className="hidden gap-x-3 sm:inline-flex">
              {terminalRoute?.keycap && <span><kbd className="mr-1">{terminalRoute.keycap}</kbd>terminal</span>}
              {codexRoute?.keycap && <span><kbd className="mr-1">{codexRoute.keycap}</kbd>Codex</span>}
            </span>
          )}
          {mode === 'simple' && (
            <button
              type="button"
              className="ml-auto text-primary hover:underline disabled:opacity-50 disabled:hover:no-underline"
              disabled={!text.trim() || busy}
              onClick={() => send('talk')}
            >
              {HOME_TALK_LINK}
            </button>
          )}
        </div>
      </div>
      <SkillOffWarning skills={pickedInUse} states={skillStates} projectKey={projectKey} projectLabel={selectedProjectLabel} form={skillForm} />
      {spawn.error && <p role="alert" className="mt-1.5 text-xs text-destructive">{spawn.error.message}</p>}
      {terminalError && <p role="alert" className="mt-1.5 text-xs text-destructive">{terminalError}</p>}
      {planError && <p role="alert" className="mt-1.5 text-xs text-destructive">{planError}</p>}
      {!model && <p className="mt-1.5 text-xs text-muted-foreground">Choose a model to start the conversation.</p>}
    </div>
  );
}

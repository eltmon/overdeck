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
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertCircle, Mic, MicOff } from 'lucide-react';
import { $createParagraphNode, $createTextNode, $getRoot, $getSelection, $isRangeSelection, type LexicalEditor } from 'lexical';

import { ComposerPromptEditor } from '../chat/ComposerPromptEditor';
import { VoiceWidget } from '../chat/VoiceWidget';
import { clearDraft, loadDraft } from '../../lib/composerDraft';
import { HOME_TALK_LINK, homeEditorHint, homeSendRoutes, homeWhere, seedDiscussPrompt, type HomeRouteId } from './homeComposerIntents';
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
import { useAgentsWorking } from '../../lib/selectors/agentsWorking';
import type { UiMode } from '../../lib/simple/uiMode';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { FallbackModelNotice } from '../chat/FallbackModelNotice';

/** The prompt editor's draft key on Home: its draft lives in `conv-draft:home-composer`. */
const HOME_DRAFT_KEY = 'home-composer';

const TALK_PROJECT_STORAGE_KEY = 'overdeck:talk-project';

interface ConversationSpawn {
  name: string;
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
  const [text, setText] = useState(() => loadDraft(HOME_DRAFT_KEY));
  const [autoFocus] = useState(() => !isOtherInputFocused());
  useTypeToFocus((char) => {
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
    if (autoFocus) editorRef.current?.focus();
  }, [autoFocus]);

  // PAN-6033 (C-1): a "Things to try" chip puts its text in the editor,
  // replacing what is there, and focuses it.
  const seed = useHomeComposerSeed((s) => s.seed);
  useEffect(() => {
    const editor = editorRef.current;
    if (!seed || !editor) return;
    editor.update(() => {
      const root = $getRoot();
      root.clear();
      root.append($createParagraphNode().append($createTextNode(seed.text)));
    });
    setText(seed.text);
    editor.focus();
    useHomeComposerSeed.getState().clear();
  }, [seed]);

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

  // D-9: one agents-working read, grouped by project for the chip's "<n> active".
  const { rows: workingRows } = useAgentsWorking();
  const activeCounts: Record<string, number> = {};
  for (const row of workingRows) {
    if (row.projectKey) activeCounts[row.projectKey] = (activeCounts[row.projectKey] ?? 0) + 1;
  }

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

  const routes = homeSendRoutes({ where: homeWhere(selectedProjectLabel), codexAvailable, harness });
  const terminalRoute = routes.find((r) => r.id === 'terminal');
  const codexRoute = routes.find((r) => r.id === 'codex');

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
    mutationFn: async (params: { message: string; codex: boolean }): Promise<ConversationSpawn> => {
      const res = await fetch('/api/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          harness: params.codex ? 'codex' : harness,
          message: params.message,
          ...(projectKey ? { projectKey } : {}),
          ...(effortLevels?.length !== 0 ? { effort } : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(err.error || `Failed to start the conversation (${res.status})`);
      }
      return res.json() as Promise<ConversationSpawn>;
    },
    onSuccess: (conv) => {
      rememberProjectChoice(projectKey);
      clearComposer();
      window.location.assign(`/conv/${encodeURIComponent(conv.name)}`);
    },
  });

  const openAgent = (message: string, codex: boolean) => {
    if (!model || spawn.isPending) return;
    spawn.mutate({ message, codex });
  };

  const openTalk = (message: string) => {
    if (!model || spawn.isPending) return;
    spawn.mutate({ message: seedDiscussPrompt(message), codex: false });
  };

  // FR-11: a hand-off that could not be stored keeps the text and says so.
  const [terminalError, setTerminalError] = useState<string | null>(null);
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

  // D-6: every route does nothing when the trimmed text is empty.
  const sendText = (id: HomeRouteId, raw: string) => {
    const message = raw.trim();
    if (!message) return;
    if (id === 'conversation') openAgent(message, false);
    else if (id === 'codex') openAgent(message, true);
    else if (id === 'talk') openTalk(message);
    else openTerminal(message);
  };
  const send = (id: HomeRouteId) => sendText(id, text);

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
      <div className={styles.composerBox} data-testid="home-composer-card">
        <ComposerPromptEditor
          conversationName={HOME_DRAFT_KEY}
          slashCommandsEnabled={false}
          fileRootId={projectKey ? `project:${projectKey}` : null}
          placeholder={homeEditorHint(Boolean(projectKey))}
          disabled={spawn.isPending}
          onCommandKeyDown={(key) => send(key === 'Enter' ? 'conversation' : 'terminal')}
          onShiftCommandEnter={() => {
            if (codexAvailable) send('codex');
          }}
          editorRef={editorRef}
          onChange={setText}
          contentEditableTestId="home-composer-input"
        />
        {/* NFR-3: at 640 px and below the toolbar wraps, the chip takes its own
            row and the model picker keeps only its icon and cost warning. */}
        <div className={`${styles.composerToolbar} flex-wrap gap-y-1`}>
          <div className="min-w-0 max-sm:order-first max-sm:basis-full" data-testid="home-composer-project-slot">
            <HomeComposerProjectChip
              projects={projects}
              value={projectKey}
              onChange={(key) => setProjectChoice(key ?? null)}
              activeCounts={activeCounts}
              disabled={spawn.isPending}
            />
          </div>
          <div className="min-w-0 max-w-full max-sm:[&_[class*=pickerLabel]]:hidden" data-testid="home-composer-model">
            <ModelPicker value={model} onChange={setModel} harness={harness} onHarnessChange={setHarness} followProviderDefault disabled={spawn.isPending} />
          </div>
          <div className="min-w-0 max-w-full">
            <EffortPicker value={effort} onChange={setEffort} availableLevels={effortLevels} disabled={spawn.isPending} />
          </div>
          <div className={styles.composerToolbarSpacer} />
          <button
            type="button"
            className={voiceOpen ? styles.voiceToolbarButtonActive : styles.voiceToolbarButton}
            onClick={() => setVoiceOpen((open) => !open)}
            disabled={spawn.isPending}
            aria-label="Voice input"
            title={voiceState.error ? `Voice error: ${voiceState.error}` : 'Voice input'}
          >
            {voiceState.error ? <AlertCircle size={16} /> : voiceState.isListening ? <MicOff size={16} /> : <Mic size={16} />}
          </button>
          <HomeSendButton routes={routes} disabled={!text.trim() || spawn.isPending} onSend={send} />
        </div>
        {voiceOpen && (
          <VoiceWidget
            onInsert={appendVoiceText}
            onSendDirect={(voiceText) => sendText('conversation', voiceText)}
            onStateChange={setVoiceState}
          />
        )}
      </div>
      {/* FR-6: the hint line names the Enter route and where it runs. */}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 px-1 text-xs text-muted-foreground" data-testid="home-composer-hint">
        <span>
          <kbd className="mr-1">↵</kbd>starts a conversation{' '}
          {selectedProjectLabel ? (
            <b className="font-medium text-foreground">{homeWhere(selectedProjectLabel)}</b>
          ) : (
            homeWhere(undefined)
          )}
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
            disabled={!text.trim() || spawn.isPending}
            onClick={() => send('talk')}
          >
            {HOME_TALK_LINK}
          </button>
        )}
      </div>
      {spawn.error && <p role="alert" className="mt-1.5 text-xs text-destructive">{spawn.error.message}</p>}
      {terminalError && <p role="alert" className="mt-1.5 text-xs text-destructive">{terminalError}</p>}
      {!model && <p className="mt-1.5 text-xs text-muted-foreground">Choose a model to start the conversation.</p>}
    </div>
  );
}

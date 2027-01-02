/**
 * The one header of a conversation on the phone (PAN-8340): Back, the state, the title on one line, Stop
 * while a turn can be stopped, and "⋯" with a sheet that has everything else the desktop's header shows.
 *
 * `ConversationPanel` renders it (`renderHeader`), because it reads the panel's questions and bookmarks. The
 * bar is portaled into `slot` above the panel, which scrolls while the keyboard is open.
 */
import { type ReactNode, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { connectionBreakText } from '@overdeck/contracts';
import { Check, ChevronLeft, Cpu, Loader2, MessageCircleQuestion, MessageSquare, MoreHorizontal, Pencil, Sparkles, Square, SquareTerminal, type LucideIcon } from 'lucide-react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';

import { copyPath } from '../../lib/copyPath';
import { localSession, useConnectionBreakFeed, useConnectionBreaks } from '../../lib/useConnectionBreak';
import { useRenderClock } from '../../lib/useRenderClock';
import { isLiveMachineState, RemoteHeaderActions } from '../chat/ConversationMachineBanner';
import { type ConversationHeaderProps, useConversationHeaderActions } from '../chat/header/ConversationHeader';
import { ConversationHeaderMenu } from '../chat/header/ConversationHeaderMenu';
import { questionCountsText, useConversationQuestions } from '../chat/questions/ConversationQuestions';
import type { Conversation } from '../CommandDeck/ConversationList';
import { resolveConversationStatus } from '../CommandDeck/conversationStatus';
import { ConversationStatusSlot } from '../CommandDeck/ConversationStatusSlot';
import { isOfflineLinked } from '../CommandDeck/LinkedConversationRow';
import type { ConversationProjectChip } from '../CommandDeck/projectsData';
import { PullRequestBadge } from '../primitives/PullRequestBadge';
import { Money } from '../shared/Money';
import { SessionSkillsError, type SkillsTarget, useSessionSkills, useSkillsPanelStore } from '../skills/sessionSkills';
import { MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS, MobileScreenHeader } from './brand';
import { useOwnerTabs } from './browser/MobileBrowserEntry';
import { mobileConversationPath, navigateMobilePath } from './mobileNavigation';
import { fetchMobileProjects, MOBILE_PROJECTS_QUERY_KEY } from './mobileProjects';
import { conversationActions } from './phoneActions';
import { focusOnMount } from './PhoneModelList';
import { modelNameOf, PhoneFact, PhoneModelView, programNameOf } from './PhoneModelView';
import { PhoneLinkList, type PhoneLink } from './PhoneNavigation';
import { PhoneSheet } from './PhonePrimitives';

const ICON_BUTTON = 'flex min-h-touch min-w-touch shrink-0 items-center justify-center text-foreground active:bg-muted';
const ROW = 'phone-row flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left';
const BUTTON = 'min-h-touch rounded-sm border border-border px-4 text-sm font-medium text-foreground active:bg-muted disabled:text-muted-foreground';

export interface PhoneConversationHeaderProps {
  header: ConversationHeaderProps;
  /** The summary of the conversation, while "About this conversation" is open. */
  about: ReactNode;
  /** The place above the panel that takes the bar. */
  slot: HTMLElement;
  onBack: () => void;
}

export function PhoneConversationHeader({ header, about, slot, onBack }: PhoneConversationHeaderProps) {
  const { conversation, aboutOpen, onToggleAbout } = header;
  const [open, setOpen] = useState(false);
  // In the same sheet, like "About this conversation": a second one would take the history step of the first.
  const [modelOpen, setModelOpen] = useState(false);
  const ownRef = useRef<HTMLButtonElement>(null);
  const questions = useConversationQuestions();
  // "My questions" closes on a press outside of it, but not on this button, and gives the focus back to it.
  const moreRef = questions?.buttonRef ?? ownRef;
  const { project, native, canAbort, abort, rename, retitle } = useConversationHeaderActions(conversation, header.isWorking);
  const { fresh, waiting } = questions?.counts ?? { fresh: 0, waiting: 0 };
  const closeMenu = () => {
    setOpen(false);
    setModelOpen(false);
  };
  const close = () => {
    closeMenu();
    if (aboutOpen) onToggleAbout();
  };

  return (
    <>
      {createPortal(
        <MobileScreenHeader
          leading={
            <>
              <button type="button" aria-label="Back" onClick={onBack} className={`${ICON_BUTTON} -ml-[12px]`}>
                <ChevronLeft className="h-6 w-6" aria-hidden />
              </button>
              <StateMark header={header} />
              <h1 className="min-w-0 flex-[1_1_0%] truncate text-sm font-medium text-foreground">{titleOf(conversation)}</h1>
            </>
          }
          trailing={
            <>
              {canAbort && (
                <button type="button" aria-label="Stop current turn" disabled={abort.isPending} onClick={() => abort.mutate()} className={ICON_BUTTON}>
                  {abort.isPending ? <Loader2 className="h-5 w-5 animate-spin" aria-hidden /> : <Square className="h-5 w-5" aria-hidden />}
                </button>
              )}
              <button
                ref={moreRef}
                type="button"
                aria-label={[
                  'More conversation actions',
                  ...(fresh > 0 ? [`${fresh} new ${fresh === 1 ? 'answer' : 'answers'}`] : []),
                  ...(waiting > 0 ? [`${waiting} ${waiting === 1 ? 'question waits' : 'questions wait'} for you`] : []),
                ].join(', ')}
                aria-haspopup="dialog"
                aria-expanded={open || aboutOpen}
                onClick={() => setOpen(true)}
                className={`${ICON_BUTTON} -mr-[12px] gap-[6px] px-[12px]`}
              >
                {/* The icon of "My questions" in the sheet, and not the dot of a new answer. */}
                {waiting > 0 && <MessageCircleQuestion className="h-[1.125rem] w-[1.125rem] shrink-0 text-state-needs-you" data-testid="question-waits" aria-hidden />}
                <span className="relative inline-flex">
                  <MoreHorizontal className="h-5 w-5" aria-hidden />
                  {fresh > 0 && <span className="phone-dot absolute -right-0.5 -top-0.5 bg-primary" data-testid="new-answer-dot" aria-hidden />}
                </span>
              </button>
            </>
          }
        />,
        slot,
      )}
      {/* Mounted while the sheet is closed too: the delivery method lives in its state. */}
      <ConversationHeaderMenu
        open={open || aboutOpen}
        conversation={conversation}
        agentId={header.agentId}
        viewMode={header.viewMode}
        convMutations={header.convMutations}
        archivePending={header.archivePending}
        onArchive={header.onArchive}
        onClose={closeMenu}
        triggerRef={moreRef}
        native={native}
        aboutOpen={aboutOpen}
        onToggleAbout={onToggleAbout}
        hideToolCalls={header.hideToolCalls}
        onToggleHideToolCalls={header.onToggleHideToolCalls}
        subagentCount={header.subagentCount}
        onToggleSubagents={header.onToggleSubagents}
        retitlePending={retitle.isPending}
        onRetitle={() => retitle.mutate()}
        projectKey={project?.key ?? null}
        projectName={project?.name ?? null}
        // A page load would be cancelled by the sheet's step back, and would leave the phone app.
        onOpenConversation={(id) => navigateMobilePath(mobileConversationPath(String(id)))}
        renderSurface={(items) => (
          <PhoneSheet title={aboutOpen ? 'About this conversation' : modelOpen ? 'Model' : 'This conversation'} onClose={close} name="phone-conversation-sheet">
            {aboutOpen ? (
              <AboutView header={header} project={project} about={about} />
            ) : modelOpen ? (
              <PhoneModelView conversation={conversation} agentId={header.agentId} onClose={close} />
            ) : (
              <>
                {/* Here too, because a stopped, starting or linked chat has no message box. */}
                {native && (
                  <div className="-mx-4">
                    <PhoneLinkList label="Model" links={[{ label: 'Model', icon: Cpu, detail: `${modelNameOf(conversation)} · ${programNameOf(conversation)}`, onOpen: () => setModelOpen(true) }]} />
                  </div>
                )}
                <FirstRows conversation={conversation} onClose={close} />
                {header.showTerminal && isLiveMachineState(header.machineState) && <ViewChoice onClose={close} />}
                {!native && isLiveMachineState(header.machineState) && <RenameRow conversation={conversation} rename={rename} onClose={close} />}
                <RemoteHeaderActions conversation={conversation} />
                {conversation.origin !== 'linked' && <ConversationLinks conversation={conversation} onClose={close} />}
                <div role="menu" aria-label="Conversation actions" className="-mx-4">{items}</div>
              </>
            )}
          </PhoneSheet>
        )}
      />
    </>
  );
}

const titleOf = (conversation: Conversation) => conversation.title?.trim() || conversation.name;

/** What the conversation does now: the mark of the Chats list, and its words for a screen reader. */
function StateMark({ header: { conversation, isWorking, status, archivePending, convMutations } }: { header: ConversationHeaderProps }) {
  useConnectionBreakFeed(); // A link opens this page without the list, which else reads it.
  const broken = useConnectionBreaks().get(localSession(conversation) ?? '');
  const nowMs = useRenderClock();
  const pending = archivePending ? 'Archiving conversation'
    : convMutations.isStopPending(conversation.name) ? 'Stopping conversation'
    : status.label === 'starting' ? 'Starting'
    : null;
  if (pending) {
    return (
      <span role="status" className="inline-flex shrink-0">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden />
        <span className="sr-only">{pending}</span>
      </span>
    );
  }
  const state = resolveConversationStatus({
    ...conversation, isWorking, isAwaitingPermission: false, isCompacting: false, usageLimited: false,
    connectionBreak: broken ? connectionBreakText(broken) : null, offlineLinked: isOfflineLinked(conversation), nowMs,
  });
  return (
    <span className="phone-conversation-mark inline-flex shrink-0">
      <span aria-hidden className="inline-flex">
        <ConversationStatusSlot conv={conversation} status={state} limitEntry={null} variant="thread" interactive={false} onReopenInput={() => {}} onSelect={() => {}} />
      </span>
      <span className="sr-only">{state.label}</span>
    </span>
  );
}

/** "My questions", when there are any, and Skills, where the desktop has its button. */
function FirstRows({ conversation, onClose }: { conversation: Conversation; onClose: () => void }) {
  const questions = useConversationQuestions();
  const target: SkillsTarget = { kind: 'conversation', name: conversation.name, label: titleOf(conversation) };
  const hasSkills = conversation.id > 0 && conversation.origin !== 'linked' && conversation.origin !== 'vault';
  const skills = useSessionSkills(target, { enabled: hasSkills });
  const links: PhoneLink[] = [];
  if (questions && questions.rows.length > 0) {
    links.push({ label: 'My questions', icon: MessageCircleQuestion, detail: questionCountsText(questions.counts) || 'What you asked, and the answers', onOpen: () => questions.open('all') });
  }
  if (hasSkills && !(skills.error instanceof SessionSkillsError && skills.error.status === 404)) {
    links.push({ label: 'Skills', icon: Sparkles, detail: 'Which are on, and who can run them', count: skills.data?.effective.count, onOpen: () => useSkillsPanelStore.getState().open(target) });
  }
  return links.length > 0 ? <SheetLinks label="Questions and skills" links={links} onClose={onClose} /> : null;
}

/** The browser tabs, the issue and the project of the chat, and Usage. */
function ConversationLinks({ conversation, onClose }: { conversation: Conversation; onClose: () => void }) {
  const { data: projects } = useQuery({ queryKey: MOBILE_PROJECTS_QUERY_KEY, queryFn: fetchMobileProjects, staleTime: 60_000 });
  const tabs = useOwnerTabs({ kind: 'conversation', name: conversation.name });
  return <SheetLinks label="Chat tools" links={conversationActions(conversation, projects ?? [], tabs.data?.length)} onClose={onClose} />;
}

/** Closes the sheet first: at its end it steps back in the history, which must not undo what the row opens. */
function SheetLinks({ label, links, onClose }: { label: string; links: readonly PhoneLink[]; onClose: () => void }) {
  return (
    <div className="-mx-4">
      <PhoneLinkList label={label} links={links.map((link) => ({ ...link, onOpen: () => { onClose(); link.onOpen(); } }))} />
    </div>
  );
}

function ViewChoice({ onClose }: { onClose: () => void }) {
  return (
    <div role="radiogroup" aria-label="View" className="-mx-4 divide-y divide-border border-b border-border">
      <ViewRow label="Conversation" icon={MessageSquare} checked onClick={onClose} />
      <ViewRow label="Terminal" icon={SquareTerminal} detail="Not on the phone yet. Use a computer." />
    </div>
  );
}

function ViewRow({ label, icon: Icon, detail, checked = false, onClick }: { label: string; icon: LucideIcon; detail?: string; checked?: boolean; onClick?: () => void }) {
  return (
    <button type="button" role="radio" aria-checked={checked} disabled={!onClick} onClick={onClick} className={`${ROW} enabled:active:bg-muted`}>
      <Icon className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className={onClick ? MOBILE_ROW_TITLE_CLASS : `${MOBILE_ROW_TITLE_CLASS} !text-muted-foreground`}>{label}</span>
        {detail && <span className={MOBILE_ROW_META_CLASS}>{detail}</span>}
      </span>
      {checked && <Check className="h-5 w-5 shrink-0" aria-hidden />}
    </button>
  );
}

function RenameRow({ conversation, rename, onClose }: {
  conversation: Conversation;
  rename: ReturnType<typeof useConversationHeaderActions>['rename'];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const current = titleOf(conversation);
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) {
    return (
      <div className="-mx-4 border-b border-border">
        <button type="button" onClick={() => setDraft(current)} className={`${ROW} active:bg-muted`}>
          <Pencil className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
          <span className={MOBILE_ROW_TITLE_CLASS}>Rename</span>
        </button>
      </div>
    );
  }
  const save = () => {
    const title = draft.trim();
    if (!title || title === current) {
      onClose();
      return;
    }
    rename.mutate(title, {
      onSuccess: () => {
        // The phone's page reads the conversation under a key of its own.
        void queryClient.invalidateQueries({ queryKey: ['mobile-conversation'] });
        onClose();
      },
      onError: (error) => { toast.error(error.message); },
    });
  };
  return (
    <form className="flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); save(); }}>
      <input
        aria-label="Title of the conversation"
        autoFocus
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        className="min-h-touch min-w-0 flex-[1_1_11rem] rounded-sm border border-border bg-background px-3 text-foreground"
      />
      <button type="submit" disabled={rename.isPending} className={BUTTON}>{rename.isPending ? 'Saving…' : 'Save'}</button>
    </form>
  );
}

/** The second row of the desktop's header, with every text in full. */
function AboutView({ header: { conversation, status }, project, about }: { header: ConversationHeaderProps; project: ConversationProjectChip | null | undefined; about: ReactNode }) {
  const { cwd, branch, pullRequest, totalCost } = conversation;
  return (
    <>
      <dl className="flex flex-col gap-3">
        <PhoneFact label="Title"><span tabIndex={-1} ref={focusOnMount} className="outline-none">{titleOf(conversation)}</span></PhoneFact>
        <PhoneFact label="Status"><span className="inline-block first-letter:uppercase">{status.label}</span></PhoneFact>
        {conversation.origin === 'linked' && <PhoneFact label="Machine">{conversation.machineLabel ?? 'Another machine'}</PhoneFact>}
        {project !== undefined && <PhoneFact label="Project">{project?.name ?? 'No project'}</PhoneFact>}
        {project?.folderOutsideProject && (
          <PhoneFact label="Folder outside project">
            {`The folder is outside ${project.name} (${project.path}). The agent does not load that project's instruction files, such as CLAUDE.md.`}
          </PhoneFact>
        )}
        {cwd && (
          <PhoneFact label="Folder">
            <span className="block select-text break-all font-mono">{cwd}</span>
            <button type="button" onClick={() => void copyPath(cwd)} className={`${BUTTON} mt-2`}>Copy folder</button>
          </PhoneFact>
        )}
        {branch && (
          <PhoneFact label="Branch">
            <span className="block select-text break-all font-mono">{branch === 'HEAD' ? 'detached' : branch}</span>
            {conversation.isWorktree && <span className={MOBILE_ROW_META_CLASS}>In a worktree</span>}
          </PhoneFact>
        )}
        {pullRequest && <PhoneFact label="Pull request"><PullRequestBadge link={pullRequest} extraCount={Math.max(0, (conversation.pullRequestCount ?? 1) - 1)} /></PhoneFact>}
        {totalCost !== undefined && totalCost > 0 && <PhoneFact label="Cost"><Money usd={totalCost} className="tabular-nums" /></PhoneFact>}
        {conversation.transcriptMissing && (
          <PhoneFact label="Transcript missing">This conversation had activity, but its history file no longer exists on disk. The history cannot be recovered.</PhoneFact>
        )}
      </dl>
      {about}
    </>
  );
}

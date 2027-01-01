import { Circle } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Conversation } from '../../CommandDeck/ConversationList';
import type { ConversationProjectChip } from '../../CommandDeck/projectsData';
import { ProjectMark } from '../../frame/ProjectMark';
import { ConversationMachineChip } from '../ConversationMachineBanner';
import { ConversationBranchMeta } from '../ConversationBranchMeta';
import { Money } from '../../shared/Money';
import type { HeaderChanges } from './headerChanges';
import styles from '../../CommandDeck/styles/command-deck.module.css';

/** D1-11: a leading /home/<user>, /Users/<user> or /root becomes `~`; any other path is unchanged. */
export function abbreviateHome(path: string): string {
  return path.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)|^\/root(?=\/|$)/, '~');
}

export function commitsPushedLabel(n: number): string {
  return n === 1 ? '1 commit pushed' : `${n} commits pushed`;
}

export function commitsNotPushedLabel(n: number): string {
  return n === 1 ? '1 commit not pushed' : `${n} commits not pushed`;
}

export function filesNotCommittedLabel(n: number): string {
  return n === 1 ? '1 file not committed' : `${n} files not committed`;
}

export interface ConversationStatusLineProps {
  conversation: Conversation;
  status: { color: string; label: string; hollow: boolean };
  /** The phone app (PAN-4837): hide what its phone token cannot do. */
  native: boolean;
  /** Change data and the deck's openDock inside a Stage, else null (D1-7). */
  changes?: HeaderChanges | null;
  /** PAN-6385: the conversation's effective project. `undefined` renders no
   * project part (registered projects not loaded yet); `null` renders
   * "No project"; otherwise the chip. */
  project?: ConversationProjectChip | null;
}

const ACTION_CLASS = 'underline decoration-dotted underline-offset-2 hover:text-foreground';

function Sep() {
  return <span className={styles.conversationMetaSep} aria-hidden>·</span>;
}

/**
 * Row 2 of the conversation header — the status line in words (PAN-5291
 * D1-10): state · machine · folder · branch (+PR) · commits pushed · commits
 * not pushed · files not committed · cost. Inside a Stage the folder and the
 * change parts open the dock.
 */
export function ConversationStatusLine({ conversation, status, changes = null, project }: ConversationStatusLineProps) {
  const totals = changes?.totals ?? null;
  const openDock = changes?.openDock;
  const parts: ReactNode[] = [];
  if (totals && openDock) {
    if (totals.commitsPushed > 0) {
      parts.push(
        <button key="pushed" type="button" className={ACTION_CLASS} onClick={() => openDock({ tab: 'changes', changesScope: 'conversation' })}>
          {commitsPushedLabel(totals.commitsPushed)}
        </button>,
      );
    }
    if (totals.commitsLocal > 0) {
      parts.push(
        <button key="local" type="button" className={ACTION_CLASS} onClick={() => openDock({ tab: 'changes', changesScope: 'conversation' })}>
          {commitsNotPushedLabel(totals.commitsLocal)}
        </button>,
      );
    }
    if (totals.uncommittedFiles > 0) {
      parts.push(
        <button key="uncommitted" type="button" className={`${ACTION_CLASS} text-state-needs-you`} onClick={() => openDock({ tab: 'changes', changesScope: 'uncommitted' })}>
          {filesNotCommittedLabel(totals.uncommittedFiles)}
        </button>,
      );
    }
  }
  const cwd = conversation.cwd ?? '';
  // PAN-8322: on Windows Overdeck picks the folder of a conversation without a project, so the line says what is in it.
  const folder = project === null && /^[a-z]:\\/i.test(cwd) ? `Files in ${cwd}` : abbreviateHome(cwd);
  return (
    <div className={styles.conversationMetaRow}>
      <span className={styles.conversationTerminalStatus}>
        <Circle size={7} style={{ fill: status.hollow ? 'transparent' : status.color, color: status.color }} />
        {status.label}
      </span>
      <ConversationMachineChip conversation={conversation} />
      {project !== undefined && <Sep />}
      {project === undefined ? null : project ? (
        <span className="inline-flex min-w-0 items-center gap-1" data-testid="conversation-project" title={`Project ${project.name} · ${project.path}`}>
          <ProjectMark size="sm" name={project.name} projectKey={project.key} />
          <span className="truncate">{project.name}</span>
        </span>
      ) : (
        <span className="text-muted-foreground" data-testid="conversation-project">No project</span>
      )}
      {cwd && (
        <>
          <Sep />
          {openDock ? (
            <button type="button" className={`font-mono ${ACTION_CLASS}`} title={cwd} onClick={() => openDock({ tab: 'files' })}>
              {folder}
            </button>
          ) : (
            <span className="font-mono" title={cwd}>{folder}</span>
          )}
        </>
      )}
      {project?.folderOutsideProject && (
        <>
          <Sep />
          <span
            className="text-muted-foreground"
            data-testid="conversation-folder-outside-project"
            title={`The folder ${cwd} is outside ${project.name} (${project.path}). The agent does not load that project's instruction files, such as CLAUDE.md.`}
          >
            folder outside project
          </span>
        </>
      )}
      <ConversationBranchMeta conversation={conversation} />
      {parts.map((part, index) => (
        <span key={index} className="contents"><Sep />{part}</span>
      ))}
      {conversation.totalCost !== undefined && conversation.totalCost > 0 && (
        <>
          <Sep />
          <Money usd={conversation.totalCost} className="tabular-nums text-signal-cost-foreground" />
        </>
      )}
    </div>
  );
}

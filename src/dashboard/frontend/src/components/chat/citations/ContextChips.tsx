/**
 * Context chips in the conversation composer (PAN-6041, SPEC `send.composer-chip`, PRD §5.6):
 * one card per chip of attached notes, plus one card per copied screenshot or image. Clicking a
 * note card previews "What the agent receives", the exact envelope text the send appends.
 */
import { useState } from 'react';
import { contextEntrySummary, formatContextEnvelope } from '@overdeck/contracts';
import { MessageSquareText, StickyNote, X } from 'lucide-react';

import { attachmentEndpoint } from '../../../lib/attachmentEndpoint';
import { chipEntry, chipFiles, type ContextChip, removeChipFile, removeContextChip, useContextChips } from '../../../lib/composerContextChips';
import styles from '../../CommandDeck/styles/command-deck.module.css';

const basename = (path: string) => path.split('/').pop() || path;

/** "3 notes · feature-acme-42.acme.localhost/orders" or "2 review notes · issue:PAN-1". */
export function contextChipName(chip: ContextChip): string {
  const { detail } = contextEntrySummary(chipEntry(chip));
  const count = chip.noteIds.length;
  const noun = chip.kind === 'browser-notes' ? (count === 1 ? 'note' : 'notes') : count === 1 ? 'review note' : 'review notes';
  return detail ? `${count} ${noun} · ${detail}` : `${count} ${noun}`;
}

function NoteChipCard({ conversationName, chip }: { conversationName: string; chip: ContextChip }) {
  const [previewing, setPreviewing] = useState(false);
  const Icon = chip.kind === 'browser-notes' ? StickyNote : MessageSquareText;
  return (
    <div data-testid="composer-context-chip" className={styles.composerImageCard} style={{ maxWidth: 280 }}>
      <button
        type="button"
        aria-expanded={previewing}
        onClick={() => setPreviewing((open) => !open)}
        className="flex min-w-0 items-center gap-2 border-0 bg-transparent p-0 text-left"
      >
        <Icon size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        <span className={styles.composerImageMeta}>
          <span className={styles.composerImageName}>{contextChipName(chip)}</span>
          <span className={styles.composerImageStatus}>
            {chip.kind === 'browser-notes' ? 'Design Mode notes · click to preview' : 'Diff review notes · click to preview'}
          </span>
        </span>
      </button>
      <button
        type="button"
        aria-label="Remove the notes"
        title="Remove the notes"
        className={styles.composerImageRemoveButton}
        onClick={() => removeContextChip(conversationName, chip.id)}
      >
        <X size={14} />
      </button>
      {previewing ? (
        <div
          role="dialog"
          aria-label="What the agent receives"
          className="absolute bottom-full left-0 z-20 mb-1 w-[min(560px,80vw)] rounded border border-border bg-popover p-2 shadow-md"
        >
          <div className="mb-1 text-xs font-medium text-foreground">What the agent receives</div>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] text-foreground">
            {formatContextEnvelope([chipEntry(chip)])}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

function FileCard({ conversationName, chipId, path }: { conversationName: string; chipId: string; path: string }) {
  const name = basename(path);
  return (
    <div data-testid="composer-context-file" className={styles.composerImageCard}>
      <img
        src={`${attachmentEndpoint(conversationName)}/attachments/${encodeURIComponent(name)}`}
        alt={name}
        width={56}
        height={36}
        className="shrink-0 rounded object-cover"
        style={{ width: 56, height: 36 }}
      />
      <span className={styles.composerImageName}>{name}</span>
      <button
        type="button"
        aria-label="Remove the screenshot"
        title="Remove the screenshot"
        className={styles.composerImageRemoveButton}
        onClick={() => removeChipFile(conversationName, chipId, path)}
      >
        <X size={14} />
      </button>
    </div>
  );
}

export function ContextChips({ conversationName }: { conversationName: string }) {
  const chips = useContextChips(conversationName);
  if (chips.length === 0) return null;
  return (
    <div data-testid="composer-context-chips" className={styles.composerImageStrip}>
      {chips.map((chip) => (
        <div key={chip.id} className="contents">
          <NoteChipCard conversationName={conversationName} chip={chip} />
          {chipFiles(chip).map((path) => (
            <FileCard key={path} conversationName={conversationName} chipId={chip.id} path={path} />
          ))}
        </div>
      ))}
    </div>
  );
}

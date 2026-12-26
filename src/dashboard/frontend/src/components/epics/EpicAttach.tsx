/** Attaches a loose pull request to the epic: look it up, then confirm (PAN-7139). */
import { useState, type FormEvent } from 'react';
import type { EpicItemWriteResponse, EpicReadResponse } from '@overdeck/contracts';

import { addEpicItem, removeEpicItem } from './epicApi';
import { shortPr } from './epicModel';
import { BUTTON, EpicPanel, FIELD, STRONG_BUTTON } from './EpicParts';
import { foundStateText, prForge } from './epicText';
import { errorText, useEpicActions, type EpicDone } from './useEpic';

export function EpicAttach({ epic, onClose }: { epic: EpicReadResponse; onClose: () => void }) {
  const { run } = useEpicActions();
  const [text, setText] = useState('');
  const [found, setFound] = useState<EpicItemWriteResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pr = found?.pullRequest ?? null;

  const lookUp = (event: FormEvent) => {
    event.preventDefault();
    const subject = text.trim();
    if (!subject || busy) return;
    setBusy(true);
    setError(null);
    setFound(null);
    void addEpicItem(epic.key, { kind: 'pull-request', subject }, true).then(
      (answer) => { setBusy(false); setFound(answer); },
      (failure: unknown) => { setBusy(false); setError(errorText(failure)); },
    );
  };
  const attach = () => {
    if (!pr) return;
    setBusy(true);
    setError(null);
    void run(() => addEpicItem(epic.key, { kind: 'pull-request', subject: pr.url }), ({ item }): EpicDone => ({
      text: 'Attached', ...(item ? { undo: () => removeEpicItem(epic.key, item.id) } : {}),
    })).then((failure) => {
      setBusy(false);
      if (failure) setError(failure);
      else onClose();
    });
  };

  return (
    <EpicPanel title="Attach a pull request" lead="Paste a link to any pull request you can read. Its state then follows GitHub or GitLab." label="Attach a pull request" testId="epic-attach" className="mb-2.5" onClose={onClose}>
      <form onSubmit={lookUp} className="mt-2 flex gap-2">
        <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Link, or owner/repo#number" aria-label="Pull request to attach" className={FIELD} />
        <button type="submit" disabled={busy || !text.trim()} className={BUTTON}>Look up</button>
      </form>
      {error ? <p role="alert" className="mt-2 text-[12px] text-destructive-foreground [overflow-wrap:anywhere]">{error}</p> : null}
      {pr ? (
        <div data-testid="epic-attach-preview" className="mt-2.5 border-t border-border pt-2.5 text-[12px]">
          <p className="text-muted-foreground [overflow-wrap:anywhere]">
            <span className="font-mono-ui text-body-foreground">{pr.repository} {prForge(pr.url) === 'GitLab' ? '!' : '#'}{pr.number}</span>
            {' '}<span className="font-medium text-foreground">{pr.title}</span>
            <span className="block">{[pr.author ? `by ${pr.author}` : null, foundStateText(pr.state, pr.isDraft)].filter(Boolean).join(' · ')}</span>
          </p>
          {found?.item ? <p className="mt-2 text-foreground">Already attached.</p> : (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 basis-[160px] text-foreground">Attach {shortPr(pr)} to {epic.key}?</span>
              <button type="button" disabled={busy} onClick={() => setFound(null)} className={BUTTON}>Cancel</button>
              <button type="button" disabled={busy} onClick={attach} className={STRONG_BUTTON}>Attach</button>
            </div>
          )}
        </div>
      ) : null}
    </EpicPanel>
  );
}

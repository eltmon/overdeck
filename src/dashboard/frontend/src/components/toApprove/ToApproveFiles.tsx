/**
 * The files of an entry of "To approve" (PAN-7891): a picture as a picture, the start of a text file, and
 * the rest by name, kind and size. The owner approves the bytes that are shown here.
 *
 * An answer of Overdeck can have files too (PAN-8250): the ones that its conversation named, which go to the place. In
 * Google Chat a file goes out as text, or as a download link when it has `link` (PAN-8329), and each one says which. The
 * yes tells the machine that the card said so, so these sentences and `linksShown` in lib/toApprove.ts belong together.
 *
 * The owner can read the whole text of an answer's file here, because all of it goes out.
 *
 * Somebody else sent them or a model named them, so text is React text and never HTML, and nothing is opened in the page. A file
 * comes through `fetch`, because an `<img>` with the route's address does not pass the phone's secure channel.
 */
import { useEffect, useState } from 'react';
import { notSentLine } from '@overdeck/contracts';

import { fetchToApproveFile, type ToApproveEntry } from '../../lib/toApprove';
import { cn } from '../../lib/utils';
import { formatSize } from '../explorer/viewers/shared/formatSize';
import { RowButton } from '../home/sheet/RowButton';
import { shareDownload } from '../mobile/browser/MobileBrowserDownloads';
import { usePhoneCapabilities } from '../mobile/phoneCapabilities';

type KeptFile = Extract<ToApproveEntry['attachments'], { state: 'ready' }>['kept'][number];

const TEXT_SHOWN = 2_000;
const UNKNOWN_TYPE = 'application/octet-stream';

/** A picture has a kind only when Overdeck checked it. Without `link` the rest are PDF files and text. */
function kindOf({ name, type, link }: KeptFile): 'picture' | 'text' | 'other' {
  if (type.startsWith('image/')) return 'picture';
  if (link !== undefined) return link === 'text' ? 'text' : 'other';
  return name.toLowerCase().endsWith('.pdf') ? 'other' : 'text';
}

/** How a file of an answer gets into a Google Chat space. */
function wayOut({ link }: KeptFile): string {
  if (link === undefined) return 'Goes out as text: a message with its whole content.';
  const asLink = 'Goes out as a download link. overdeck.ai keeps an encrypted copy for 7 days. Everybody who has the link can download it.';
  return link === 'binary' ? `${asLink} Overdeck did not check it for keys and passwords.` : asLink;
}

type Preview = { readonly url: string } | { readonly text: string } | 'failed';

function FileRow({ entryId, file, answer, inGoogleChat }: { entryId: string; file: KeptFile; answer: boolean; inGoogleChat: boolean }) {
  const { n, name, type, size } = file;
  const kind = kindOf(file);
  const capabilities = usePhoneCapabilities();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (kind === 'other') return;
    const controller = new AbortController();
    let url: string | null = null;
    void fetchToApproveFile(entryId, n, type, controller.signal)
      .then(async (blob): Promise<Preview> => {
        if (kind === 'text') return { text: await blob.text() };
        if (!controller.signal.aborted) url = URL.createObjectURL(blob);
        return { url: url ?? '' };
      })
      .catch((): Preview => 'failed')
      .then((loaded) => {
        if (!controller.signal.aborted) setPreview(loaded);
      });
    return () => {
      controller.abort();
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, [entryId, n, type, kind]);

  // A promise chain, not try/throw: the React Compiler skips components with either.
  const download = () => {
    setBusy(true);
    setProblem(null);
    void fetchToApproveFile(entryId, n, type)
      .then((blob) => shareDownload(capabilities, name, blob))
      .catch((cause: unknown) => {
        // Closing the share sheet without choosing is not an error.
        if (!(cause instanceof DOMException && cause.name === 'AbortError')) setProblem('The file could not be downloaded.');
      })
      .then(() => setBusy(false));
  };

  return (
    <li data-testid="to-approve-file" className="space-y-1.5 rounded-md border border-border px-2 py-1.5">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 break-words text-xs text-foreground">
          {name} <span className="text-muted-foreground">{type === UNKNOWN_TYPE ? '' : `${type}, `}{formatSize(size)}</span>
        </p>
        <RowButton disabled={busy} onClick={download}>Download</RowButton>
      </div>
      {answer && inGoogleChat && <p className="text-xs text-muted-foreground">{wayOut(file)}</p>}
      {kind !== 'other' && preview === null && <p className="text-xs text-muted-foreground">Loading…</p>}
      {preview === 'failed' && <p className="text-xs text-muted-foreground">The file could not be shown.</p>}
      {preview !== null && preview !== 'failed' && ('url' in preview
        ? <img src={preview.url} alt={name} className="max-h-64 max-w-full rounded-sm border border-border object-contain" />
        : <>
            <p className={cn('overflow-y-auto overscroll-contain whitespace-pre-wrap break-words text-xs text-foreground', all ? 'max-h-96' : 'max-h-40')}>{all ? preview.text : preview.text.slice(0, TEXT_SHOWN)}</p>
            {preview.text.length > TEXT_SHOWN && (answer
              ? <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {all ? `These are all ${preview.text.length.toLocaleString('en-US')} characters.` : `These are the first 2,000 of ${preview.text.length.toLocaleString('en-US')} characters.`}
                  <RowButton expanded={all} label={`${all ? 'Show less' : 'Show all'} of ${name}`} onClick={() => setAll(!all)}>{all ? 'Show less' : 'Show all'}</RowButton>
                </div>
              : <p className="text-xs text-muted-foreground">These are the first 2,000 characters. Download the file to read all of it.</p>)}
          </>)}
      {problem !== null && <p role="alert" className="text-xs text-destructive">{problem}</p>}
    </li>
  );
}

export function ToApproveFiles({ entry: { id, kind, service, files, attachments, prepared } }: { entry: ToApproveEntry }) {
  if (files === 0) return null;
  if (attachments === undefined) {
    return <p className="text-xs text-muted-foreground">{files} {files === 1 ? 'file' : 'files'}, which Overdeck does not get.</p>;
  }
  if (attachments.state === 'loading') return <p role="status" className="text-xs text-muted-foreground">Loading files…</p>;
  const { kept, left } = attachments;
  const answer = kind === 'answer';
  const inGoogleChat = service === 'google-chat';
  const what = prepared === undefined ? 'answer' : 'message';
  const refused = answer ? 'Not attached' : 'Not passed on';
  return (
    <div className="space-y-1.5">
      {answer && kept.length > 0 && (
        <p className="text-xs text-foreground">
          {inGoogleChat ? 'Everybody in the space can read or download' : 'Everybody in the channel can open'} {kept.length === 1 ? 'this file. Look at it' : 'these files. Look at each one'} before you send it.
        </p>
      )}
      {kept.length > 0 && <ul aria-label="Files that go along" className="space-y-1.5">{kept.map((file) => <FileRow key={file.n} entryId={id} file={file} answer={answer} inGoogleChat={inGoogleChat} />)}</ul>}
      {answer && left.length > 0 && <p className="text-xs text-foreground">Only you see this list:</p>}
      {left.length > 0 && (
        <ul aria-label={answer ? 'Files that are not attached' : 'Files that are not passed on'} className="space-y-0.5 text-xs text-muted-foreground">
          {left.map(({ name, why }, index) => <li key={index} className="break-words">{refused}: <span className="text-foreground">{name}</span> ({why})</li>)}
        </ul>
      )}
      {answer && kept.length > 0 && <p className="break-words text-xs text-muted-foreground">Without the files, the {what} ends with: <span className="text-foreground">{notSentLine(kept.map(({ name }) => name), what)}</span></p>}
    </div>
  );
}

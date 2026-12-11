/**
 * Settings → Browser → Agents & memory → Captures (PAN-6052, browser epic PAN-6035 pillar P16,
 * SPEC row 48, PRD D-3, D-5, D-7, D-15): how long screenshots and recordings are kept, the
 * recording frame rate, whether recordings show key presses and clicks, the captures folder's
 * usage and the 10 newest captures. The three settings save through `PUT /api/browser/settings`.
 */
import type { BrowserCapture, BrowserRecordingFrameRate } from '@overdeck/contracts';
import { BROWSER_CAPTURE_RETENTION_DAYS } from '@overdeck/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';

import { captureFileUrl, deleteCapture, listCaptures, revealCapture } from '../../../lib/browserCapturesApi';
import { Toggle } from '../Shared/Toggle';
import { useBrowserSettings, useWriteBrowserSettings } from './browserSettingsApi';
import { Segmented } from './Segmented';

export const CAPTURES_SECTION_ID = 'captures';
const CAPTURES_KEY = ['browser', 'captures'] as const;
const RECENT_LIMIT = 10;
const BUTTON_CLASS = 'text-xs text-muted-foreground underline disabled:opacity-50';

const FRAME_RATES: ReadonlyArray<{ value: '30' | '60'; label: string }> = [
  { value: '30', label: '30 fps' },
  { value: '60', label: '60 fps' },
];

export function formatCaptureSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function RetentionDays({ value, disabled, onSave }: { value: number; disabled: boolean; onSave: (days: number) => void }) {
  const [text, setText] = useState(String(value));
  const [shown, setShown] = useState(value);
  // A saved value from the server replaces what is typed.
  if (shown !== value) {
    setShown(value);
    setText(String(value));
  }
  const { min, max } = BROWSER_CAPTURE_RETENTION_DAYS;
  const days = Number(text);
  const valid = Number.isInteger(days) && days >= min && days <= max;
  return (
    <span className="flex items-center gap-2">
      <input
        type="number"
        aria-label="Keep screenshots and recordings for"
        className="h-8 w-20 rounded-md border border-border bg-background px-2.5 text-sm text-foreground"
        min={min}
        max={max}
        value={text}
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          if (valid && days !== value) onSave(days);
          else if (!valid) setText(String(value));
        }}
      />
      <span className="text-sm text-muted-foreground">days</span>
    </span>
  );
}

function CaptureRow({ capture, onDelete, deleting }: { capture: BrowserCapture; onDelete: () => void; deleting: boolean }) {
  const copyPath = () => {
    navigator.clipboard.writeText(capture.path).then(
      () => toast('Path copied'),
      (error: unknown) => toast(`Couldn't copy the path: ${messageOf(error)}`),
    );
  };
  return (
    <li className="list-row flex items-center justify-between gap-3 py-1" data-capture={capture.name}>
      <span className="min-w-0">
        <span className="block truncate font-mono-ui text-xs text-foreground">{capture.name}</span>
        <span className="text-xs text-muted-foreground">
          {capture.kind === 'screenshot' ? 'Screenshot' : 'Recording'} · {formatCaptureSize(capture.sizeBytes)} ·{' '}
          {new Date(capture.createdAt).toLocaleString()}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <button type="button" className={BUTTON_CLASS} onClick={() => window.open(captureFileUrl(capture.name), '_blank', 'noopener,noreferrer')}>
          Open
        </button>
        <button type="button" className={BUTTON_CLASS} onClick={copyPath}>
          Copy path
        </button>
        <button type="button" className={BUTTON_CLASS} disabled={deleting} onClick={onDelete}>
          Delete
        </button>
      </span>
    </li>
  );
}

export function CapturesSection() {
  const settings = useBrowserSettings();
  const write = useWriteBrowserSettings();
  const queryClient = useQueryClient();
  const captures = useQuery({ queryKey: CAPTURES_KEY, queryFn: listCaptures });
  const remove = useMutation({
    mutationFn: deleteCapture,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: CAPTURES_KEY }),
    onError: (error: unknown) => toast(`Couldn't delete the capture: ${messageOf(error)}`),
  });
  const data = settings.data;
  const busy = !data || write.isPending;
  const list = captures.data;
  const newest = list?.captures[0];
  return (
    <div id={CAPTURES_SECTION_ID} className="mt-4 border-t border-border pt-4">
      <h4 className="text-sm font-medium text-foreground">Captures</h4>
      <p className="text-xs text-muted-foreground mt-0.5">
        Screenshots and recordings you take from the browser pane. Agent captures follow the same retention.
      </p>

      <div className="flex items-center justify-between gap-4 py-3">
        <span className="text-sm font-medium text-foreground">Keep screenshots and recordings for</span>
        <RetentionDays
          value={data?.captureRetentionDays ?? BROWSER_CAPTURE_RETENTION_DAYS.default}
          disabled={busy}
          onSave={(days) => write.mutate({ captureRetentionDays: days })}
        />
      </div>

      <div className="flex items-center justify-between gap-4 py-3">
        <span className="text-sm font-medium text-foreground">Recording frame rate</span>
        <Segmented
          label="Recording frame rate"
          value={String(data?.recordingFrameRate ?? 30) as '30' | '60'}
          options={FRAME_RATES}
          disabled={busy}
          onChange={(value) => write.mutate({ recordingFrameRate: Number(value) as BrowserRecordingFrameRate })}
        />
      </div>

      <div className="flex items-center justify-between gap-4 py-3">
        <div className="min-w-0">
          <span className="text-sm font-medium text-foreground">Show key presses and clicks in recordings</span>
          <p className="text-xs text-muted-foreground mt-0.5">Keys typed into password fields are never shown.</p>
        </div>
        <Toggle
          ariaLabel="Show key presses and clicks in recordings"
          checked={data?.recordingShowInput ?? true}
          disabled={busy}
          onChange={(recordingShowInput) => write.mutate({ recordingShowInput })}
        />
      </div>

      {list ? (
        <div className="flex items-center justify-between gap-4 py-2" data-captures-usage>
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            {list.count} {list.count === 1 ? 'capture' : 'captures'} · {formatCaptureSize(list.totalBytes)} in{' '}
            <span className="font-mono-ui">{list.directory}</span>
          </span>
          <button
            type="button"
            className={BUTTON_CLASS}
            disabled={!newest}
            onClick={() => newest && revealCapture(newest.name).catch((error: unknown) => toast(`Couldn't show the folder: ${messageOf(error)}`))}
          >
            Show folder
          </button>
        </div>
      ) : null}

      <div className="py-2">
        <span className="text-sm font-medium text-foreground">Recent captures</span>
        {list && list.captures.length === 0 ? <p className="text-xs text-muted-foreground mt-0.5">No captures yet.</p> : null}
        <ul className="mt-1">
          {(list?.captures ?? []).slice(0, RECENT_LIMIT).map((capture) => (
            <CaptureRow
              key={capture.name}
              capture={capture}
              deleting={remove.isPending}
              onDelete={() => remove.mutate(capture.name)}
            />
          ))}
        </ul>
      </div>
      {(captures.error ?? write.error) && <p className="text-xs text-destructive">{messageOf(captures.error ?? write.error)}</p>}
    </div>
  );
}

/** Diagnostics → Speech (PAN-6732): the `activity.tts` stream, with replay. */
import { useMutation, useQuery } from '@tanstack/react-query';
import { Loader2, Play } from 'lucide-react';
import { toast } from 'sonner';
import { useDashboardStore } from '../../lib/store';
import { DiagnosticsEmpty, DiagnosticsList, DiagnosticsLoading, DiagnosticsNote, RowTime } from './DiagnosticsList';
import { mergeActivitiesById, type TtsEntry } from './activityLogModel';

async function fetchTtsActivityREST(): Promise<TtsEntry[]> {
  const res = await fetch('/api/activity/tts');
  if (!res.ok) throw new Error('Failed to fetch TTS activity');
  return res.json() as Promise<TtsEntry[]>;
}

async function replayTtsUtterance(text: string): Promise<void> {
  const res = await fetch('/api/tts/speak', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const body = await res.json().catch(() => undefined) as { spoken?: unknown; result?: unknown; error?: unknown } | undefined;
  const error = typeof body?.error === 'string' ? body.error : undefined;
  const result = typeof body?.result === 'string' ? body.result : undefined;

  if (!res.ok) throw new Error(error || result || 'TTS daemon unavailable');
  if (body?.spoken !== true) throw new Error(error || (result ? `TTS did not speak (${result})` : 'TTS daemon unavailable'));
}

function SpeechRow({ entry }: { entry: TtsEntry }) {
  const replayMutation = useMutation({
    mutationFn: replayTtsUtterance,
    onError: (error: Error) => toast.error(`Failed to replay TTS: ${error.message}`),
  });
  const meta = [entry.issueId, typeof entry.priority === 'number' ? `P${entry.priority}` : null].filter(Boolean).join(' · ');

  return (
    <div
      data-component="tts-item"
      className="grid grid-cols-[58px_minmax(0,1fr)_auto] items-center gap-2.5 px-2.5 py-1 @[561px]:grid-cols-[86px_minmax(0,1fr)_auto]"
    >
      <RowTime iso={entry.timestamp} />
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
        <p className="min-w-0 text-xs text-body-foreground [overflow-wrap:anywhere]">{entry.utterance}</p>
        {meta && <span className="font-mono-ui text-[11px] text-muted-foreground">{meta}</span>}
      </div>
      <button
        type="button"
        onClick={() => replayMutation.mutate(entry.utterance)}
        disabled={replayMutation.isPending}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        aria-label={`Replay TTS utterance: ${entry.utterance}`}
        title="Replay TTS utterance"
        data-testid={`tts-activity-replay-${entry.id}`}
      >
        {replayMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

export function SpeechTab() {
  const ttsActivity = useDashboardStore((s) => s.ttsActivity) as unknown as TtsEntry[];
  const { data: stored = [], isLoading } = useQuery({
    queryKey: ['activity-tts'],
    queryFn: fetchTtsActivityREST,
    refetchInterval: 15_000,
    staleTime: 5_000,
  });
  const entries = mergeActivitiesById(stored, ttsActivity ?? []);

  if (isLoading && entries.length === 0) return <DiagnosticsLoading />;
  return (
    <>
      <DiagnosticsNote>What the dashboard spoke aloud.</DiagnosticsNote>
      {entries.length === 0
        ? <DiagnosticsEmpty title="No TTS utterances yet" hint="Major milestones will be spoken aloud" />
        : <DiagnosticsList items={entries} estimate={37} render={(entry) => <SpeechRow entry={entry} />} />}
    </>
  );
}

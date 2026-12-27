/**
 * Session detail drawer (PAN-457)
 */

import { useState, type ReactNode } from 'react';
import { X, ExternalLink, Sparkles } from 'lucide-react';
import { useMoneyFormat } from '../../lib/displayCurrency';
import { Money } from '../shared/Money';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { WS_METHODS } from '@overdeck/contracts';
import type { DiscoveredSessionSnapshot } from '@overdeck/contracts';
import { getTransport, type PanRpcProtocolClient } from '../../lib/wsTransport';
import { useDashboardStore } from '../../lib/store';
import { buildConversationUrl } from '../../App/routes';
import { SessionTranscript } from './SessionTranscript';

export interface Session {
  id: number;
  source?: 'discovered' | 'managed-archived';
  discoveredId?: number | null;
  conversationId?: string | null;
  conversationName?: string | null;
  conversationTitle?: string | null;
  archivedAt?: string | null;
  harness?: string | null;
  jsonlPath: string | null;
  workspacePath: string | null;
  primaryModel: string | null;
  messageCount: number;
  firstTs: string | null;
  lastTs: string | null;
  estimatedCost: number;
  tokenInput: number;
  tokenOutput: number;
  toolsUsed: string[];
  filesTouched: string[];
  tags: string[];
  summary: string | null;
  summaryDetailed?: string | null;
  enrichmentLevel: 0 | 1 | 2 | 3;
  enrichmentFailed: boolean;
  overdeckManaged: boolean;
  panIssueId: string | null;
}

interface Props {
  session: Session;
  onClose: () => void;
}

interface EnrichRequest {
  tier: 1 | 2 | 3;
  confirmed?: boolean;
  model?: string;
}

interface CostThresholdDetails {
  tier: 1 | 2 | 3;
  estimatedCost: number;
  threshold: number;
  sessionCount: number;
  model?: string;
}

async function enrichSession(sessionId: number, request: EnrichRequest): Promise<void> {
  await getTransport().request((client) =>
    (client as PanRpcProtocolClient)[WS_METHODS.enrichSessions]({
      ids: [sessionId],
      level: request.tier,
      confirmed: request.confirmed,
      ...(request.model ? { model: request.model } : {}),
    }),
  );
}

async function embedSession(sessionId: number): Promise<void> {
  await getTransport().request((client) =>
    (client as PanRpcProtocolClient)[WS_METHODS.embedSessions]({
      ids: [sessionId],
    }),
  );
}

async function unarchiveConversation(conversationName: string | null | undefined): Promise<void> {
  if (!conversationName) throw new Error('Archived conversation is missing its name');
  const response = await fetch(`/api/conversations/${encodeURIComponent(conversationName)}/unarchive`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error(`Unarchive failed: ${response.status}`);
}

function parseCostThreshold(err: unknown, request: EnrichRequest): CostThresholdDetails | null {
  const code = typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code ?? '')
    : '';
  const match = /^COST_THRESHOLD:([^:]+):([^:]+):([^:]+)$/.exec(code);
  if (!match) return null;
  return {
    tier: request.tier,
    estimatedCost: Number(match[1]),
    threshold: Number(match[2]),
    sessionCount: Number(match[3]),
    model: request.model,
  };
}

function fromRpcSession(session: DiscoveredSessionSnapshot): Session {
  return {
    id: session.id,
    source: 'discovered',
    harness: session.harness ?? null,
    jsonlPath: session.jsonlPath,
    workspacePath: session.workspacePath ?? null,
    primaryModel: session.primaryModel ?? null,
    messageCount: session.messageCount,
    firstTs: session.firstTs ?? null,
    lastTs: session.lastTs ?? null,
    estimatedCost: session.estimatedCost,
    tokenInput: session.tokenInput,
    tokenOutput: session.tokenOutput,
    toolsUsed: [...session.toolsUsed],
    filesTouched: [...session.filesTouched],
    tags: [...session.tags],
    summary: session.summary ?? null,
    summaryDetailed: session.summaryDetailed ?? null,
    conversationId: session.conversationId ?? null,
    conversationName: session.conversationName ?? null,
    conversationTitle: session.conversationTitle ?? null,
    enrichmentLevel: session.enrichmentLevel as 0 | 1 | 2 | 3,
    enrichmentFailed: session.enrichmentFailed,
    overdeckManaged: session.overdeckManaged,
    panIssueId: session.panIssueId ?? null,
  };
}

async function fetchSession(sessionId: number): Promise<Session> {
  const session = await getTransport().request((client) =>
    (client as PanRpcProtocolClient)[WS_METHODS.getDiscoveredSession]({ id: sessionId }),
  );
  return fromRpcSession(session);
}

function mergeArchivedDetail(session: Session, discovered: Session | undefined): Session {
  if (!discovered) return session;
  return {
    ...session,
    harness: discovered.harness ?? session.harness,
    jsonlPath: discovered.jsonlPath ?? session.jsonlPath,
    workspacePath: discovered.workspacePath ?? session.workspacePath,
    primaryModel: discovered.primaryModel ?? session.primaryModel,
    messageCount: discovered.messageCount || session.messageCount,
    firstTs: discovered.firstTs ?? session.firstTs,
    lastTs: discovered.lastTs ?? session.lastTs,
    estimatedCost: discovered.estimatedCost || session.estimatedCost,
    tokenInput: discovered.tokenInput || session.tokenInput,
    tokenOutput: discovered.tokenOutput || session.tokenOutput,
    toolsUsed: discovered.toolsUsed.length > 0 ? discovered.toolsUsed : session.toolsUsed,
    filesTouched: discovered.filesTouched.length > 0 ? discovered.filesTouched : session.filesTouched,
    tags: discovered.tags.length > 0 ? discovered.tags : session.tags,
    summary: discovered.summary ?? session.summary,
    summaryDetailed: discovered.summaryDetailed ?? session.summaryDetailed,
    enrichmentLevel: discovered.enrichmentLevel || session.enrichmentLevel,
    enrichmentFailed: discovered.enrichmentFailed,
    panIssueId: discovered.panIssueId ?? session.panIssueId,
  };
}

export function SessionDetail({ session, onClose }: Props) {
  const { formatCost } = useMoneyFormat();
  const queryClient = useQueryClient();
  const [pendingCost, setPendingCost] = useState<CostThresholdDetails | null>(null);
  const [customModel, setCustomModel] = useState('');
  const isArchived = session.source === 'managed-archived';
  const detailSessionId = isArchived ? session.discoveredId ?? null : session.id;
  const enrichProgress = useDashboardStore((s) => s.enrichProgressBySessionId[session.id]);

  const { data: freshSession } = useQuery({
    queryKey: ['discovered-session', detailSessionId],
    queryFn: () => fetchSession(detailSessionId!),
    staleTime: Infinity,
    placeholderData: session,
    enabled: detailSessionId != null,
  });
  const displaySession = isArchived ? mergeArchivedDetail(session, freshSession) : freshSession ?? session;
  const commandDeckConversationId = displaySession.conversationId ?? (isArchived ? String(displaySession.id) : null);

  const invalidateSessionQueries = () => {
    void queryClient.invalidateQueries({ queryKey: ['discovered-session', session.id] });
    void queryClient.invalidateQueries({ queryKey: ['discovered-sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['sessions-feed'] });
    void queryClient.invalidateQueries({ queryKey: ['sessions-feed-facets'] });
    void queryClient.invalidateQueries({ queryKey: ['discovered-sessions-search'] });
    void queryClient.invalidateQueries({ queryKey: ['discovered-sessions-stats'] });
  };

  const enrichMutation = useMutation({
    mutationFn: (request: EnrichRequest) => enrichSession(session.id, request),
    onSuccess: () => {
      setPendingCost(null);
      invalidateSessionQueries();
    },
    onError: (err, request) => {
      setPendingCost(parseCostThreshold(err, request));
    },
  });

  const embedMutation = useMutation({
    mutationFn: () => embedSession(session.id),
    onSuccess: invalidateSessionQueries,
  });

  const unarchiveMutation = useMutation({
    mutationFn: () => unarchiveConversation(displaySession.conversationName),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['archived-conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['sessions-feed'] });
      void queryClient.invalidateQueries({ queryKey: ['sessions-feed-facets'] });
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });

  const field = (label: string, value: ReactNode) => (
    <div className="flex gap-2 text-xs py-1 border-b border-border">
      <span className="text-muted-foreground w-28 shrink-0">{label}</span>
      <span className="text-foreground font-mono break-all">{value ?? '—'}</span>
    </div>
  );
  const enrichWithTier = (tier: 1 | 2 | 3) => {
    const model = customModel.trim();
    enrichMutation.mutate({ tier, ...(model ? { model } : {}) });
  };
  const openInCommandDeck = () => {
    if (!commandDeckConversationId) return;
    window.history.pushState(null, '', buildConversationUrl(String(commandDeckConversationId)));
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  return (
    <div className="flex flex-col h-full border-l border-border bg-background">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-border shrink-0">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground">Session #{displaySession.id}</span>
          <span
            className={displaySession.overdeckManaged
              ? 'rounded border border-primary/32 bg-primary/8 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-primary'
              : 'rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground'}
            title={displaySession.overdeckManaged ? 'Overdeck-managed session' : 'Ad-hoc discovered session'}
          >
            {displaySession.overdeckManaged ? `Managed${displaySession.panIssueId ? ` · ${displaySession.panIssueId}` : ''}` : 'Ad-hoc'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {commandDeckConversationId && (
            <button
              onClick={openInCommandDeck}
              className="rounded border border-border px-2 py-1 text-xs text-foreground transition-colors hover:border-border hover:bg-card"
            >
              Open in Command Deck
            </button>
          )}
          <button onClick={onClose} aria-label="Close session detail" className="text-muted-foreground/70 hover:text-foreground transition-colors">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <details open className="shrink-0 border-b border-border">
        <summary className="cursor-pointer select-none px-3 py-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground hover:text-foreground">
          Metadata and actions
        </summary>

      {/* Content */}
      <div className="max-h-[38vh] overflow-auto px-3 py-2 space-y-4">
        {/* Summary */}
        {displaySession.summary && (
          <div>
            <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mb-1">
              Summary
            </div>
            <p className="text-xs text-foreground leading-relaxed">{displaySession.summary}</p>
          </div>
        )}

        {displaySession.summaryDetailed && (
          <div>
            <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mb-1">
              Detailed
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">{displaySession.summaryDetailed}</p>
          </div>
        )}

        {/* Tags */}
        {displaySession.tags.length > 0 && (
          <div>
            <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mb-1">
              Tags
            </div>
            <div className="flex flex-wrap gap-1">
              {displaySession.tags.map((tag) => (
                <span key={tag} className="px-1.5 py-0.5 bg-muted text-muted-foreground rounded text-[10px]">
                  {tag}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Metadata */}
        <div>
          <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mb-1">
            Metadata
          </div>
          {field('Workspace', displaySession.workspacePath)}
          {field('Model', displaySession.primaryModel)}
          {field('Messages', displaySession.messageCount)}
          {field('Input tokens', displaySession.tokenInput.toLocaleString())}
          {field('Output tokens', displaySession.tokenOutput.toLocaleString())}
          {field('Est. cost', displaySession.estimatedCost > 0 ? <Money usd={displaySession.estimatedCost} /> : null)}
          {field('First active', displaySession.firstTs ? formatDate(displaySession.firstTs) : null)}
          {field('Last active', displaySession.lastTs ? formatDate(displaySession.lastTs) : null)}
          {isArchived && field('Archived at', displaySession.archivedAt ? formatDate(displaySession.archivedAt) : null)}
          {displaySession.panIssueId && field('Issue', displaySession.panIssueId)}
          {field('Enrichment', displaySession.enrichmentLevel === 0 ? 'None' : `L${displaySession.enrichmentLevel}`)}
        </div>

        {/* Tools */}
        {displaySession.toolsUsed.length > 0 && (
          <div>
            <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mb-1">
              Tools Used
            </div>
            <div className="flex flex-wrap gap-1">
              {displaySession.toolsUsed.map((tool) => (
                <span key={tool} className="px-1.5 py-0.5 bg-card text-muted-foreground rounded text-[10px] font-mono">
                  {tool}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Files touched */}
        {displaySession.filesTouched.length > 0 && (
          <div>
            <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mb-1">
              Files Touched
            </div>
            <div className="space-y-1 max-h-28 overflow-auto">
              {displaySession.filesTouched.map((file) => (
                <div key={file} className="text-[10px] text-muted-foreground font-mono break-all">
                  {file}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* JSONL path */}
        <div>
          <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mb-1">
            File
          </div>
          <div className="flex items-start gap-1">
            <ExternalLink className="h-3 w-3 text-muted-foreground/70 mt-0.5 shrink-0" />
            <span className="text-[10px] text-muted-foreground/70 font-mono break-all">{displaySession.jsonlPath ?? 'No JSONL path available'}</span>
          </div>
        </div>
      </div>

      <div className="px-3 py-2 border-t border-border">
        {isArchived ? (
          <div>
            <div className="text-[10px] text-muted-foreground mb-1.5">Archived conversation</div>
            <div className="text-[10px] text-muted-foreground/70 mb-2">
              Restore this conversation to the active Command Deck list.
            </div>
            <button
              onClick={() => unarchiveMutation.mutate()}
              disabled={unarchiveMutation.isPending || unarchiveMutation.isSuccess}
              className="rounded bg-warning/12 px-2 py-1 text-xs text-warning-foreground transition-colors hover:bg-warning/16 disabled:opacity-50"
            >
              {unarchiveMutation.isPending ? 'Unarchiving…' : 'Unarchive'}
            </button>
            {unarchiveMutation.isSuccess && (
              <div className="text-[10px] text-success mt-1">Conversation restored</div>
            )}
            {unarchiveMutation.isError && (
              <div className="text-[10px] text-destructive mt-1">
                {unarchiveMutation.error instanceof Error ? unarchiveMutation.error.message : 'Unarchive failed'}
              </div>
            )}
          </div>
        ) : (
          <>
            {displaySession.enrichmentLevel < 3 && (
              <>
                <div className="text-[10px] text-muted-foreground mb-1.5">
                  {displaySession.enrichmentFailed ? 'Enrichment failed — retry:' : 'Enrich this session'}
                </div>
                <div className="text-[10px] text-warning-foreground/80 mb-1.5">
                  Sends redacted conversation excerpts to the configured enrichment provider.
                </div>
                <label className="mb-2 block text-[10px] text-muted-foreground">
                  Custom model
                  <input
                    type="text"
                    value={customModel}
                    onChange={(e) => setCustomModel(e.target.value)}
                    placeholder="Use default provider model"
                    className="mt-1 w-full rounded border border-border bg-card px-2 py-1 text-[10px] text-foreground placeholder:text-muted-foreground/70 focus:border-primary focus:outline-none"
                  />
                </label>
                <div className="flex flex-wrap gap-2">
                  {displaySession.enrichmentLevel < 1 && (
                    <button
                      onClick={() => enrichWithTier(1)}
                      disabled={enrichMutation.isPending}
                      className="flex items-center gap-1 px-2 py-1 bg-muted hover:bg-accent text-foreground rounded text-xs transition-colors disabled:opacity-50"
                    >
                      <Sparkles className="h-3 w-3" />
                      Quick (L1)
                    </button>
                  )}
                  {displaySession.enrichmentLevel < 2 && (
                    <button
                      onClick={() => enrichWithTier(2)}
                      disabled={enrichMutation.isPending}
                      className="flex items-center gap-1 px-2 py-1 bg-muted hover:bg-accent text-foreground rounded text-xs transition-colors disabled:opacity-50"
                    >
                      <Sparkles className="h-3 w-3 text-muted-foreground" />
                      Detailed (L2)
                    </button>
                  )}
                  <button
                    onClick={() => enrichWithTier(3)}
                    disabled={enrichMutation.isPending}
                    className="flex items-center gap-1 px-2 py-1 bg-muted hover:bg-accent text-foreground rounded text-xs transition-colors disabled:opacity-50"
                  >
                    <Sparkles className="h-3 w-3 text-muted-foreground" />
                    Deep (L3)
                  </button>
                </div>
              </>
            )}
            {enrichMutation.isPending && (
              <div className="text-[10px] text-primary mt-1">Enriching…</div>
            )}
            {enrichProgress && (
              <div className={enrichProgress.success ? 'text-[10px] text-success mt-1' : 'text-[10px] text-destructive mt-1'}>
                L{enrichProgress.level} {enrichProgress.success ? 'complete' : `failed: ${enrichProgress.error ?? 'unknown error'}`} · {enrichProgress.model}
              </div>
            )}
            {pendingCost && (
              <div className="mt-2 rounded border border-warning/32 bg-warning/8 p-2 text-[10px] text-warning-foreground">
                Estimated cost {formatCost(pendingCost.estimatedCost)} exceeds threshold {formatCost(pendingCost.threshold)} for {pendingCost.sessionCount} session{pendingCost.sessionCount === 1 ? '' : 's'}.
                <button
                  onClick={() => enrichMutation.mutate({ tier: pendingCost.tier, confirmed: true, model: pendingCost.model })}
                  disabled={enrichMutation.isPending}
                  className="ml-2 rounded bg-warning/12 px-1.5 py-0.5 text-warning-foreground disabled:opacity-50"
                >
                  Confirm
                </button>
              </div>
            )}
            {enrichMutation.isError && !pendingCost && (
              <div className="text-[10px] text-destructive mt-1">Enrichment failed</div>
            )}
            <div className="mt-3 flex items-center justify-between border-t border-border pt-2">
              <div>
                <div className="text-[10px] text-muted-foreground">Semantic embedding</div>
                <div className="text-[10px] text-muted-foreground/70">Generate or refresh this session's vector index.</div>
              </div>
              <button
                onClick={() => embedMutation.mutate()}
                disabled={embedMutation.isPending}
                className="px-2 py-1 bg-muted hover:bg-accent text-foreground rounded text-xs transition-colors disabled:opacity-50"
              >
                Embed
              </button>
            </div>
            {embedMutation.isPending && <div className="text-[10px] text-primary mt-1">Embedding…</div>}
            {embedMutation.isSuccess && <div className="text-[10px] text-success mt-1">Embedding complete</div>}
            {embedMutation.isError && <div className="text-[10px] text-destructive mt-1">Embedding failed</div>}
          </>
        )}
      </div>
      </details>

      <div className="min-h-0 flex-1 overflow-hidden">
        <SessionTranscript session={displaySession} />
      </div>
    </div>
  );
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toISOString().replace('T', ' ').slice(0, 16);
  } catch {
    return iso;
  }
}

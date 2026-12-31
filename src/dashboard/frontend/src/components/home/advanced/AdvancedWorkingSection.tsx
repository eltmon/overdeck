/**
 * PAN-6033 (FR-12, D-6, D-7) — Advanced Home's Working now. Its rows are the
 * working rows (the top bar's Agents menu selector), so the row count equals
 * the "agents working" count. Each row expands to the issue's workspace rollup
 * (memory status headline, summary, latest observations). Issues that hit a
 * problem show it on their working row, or as their own row when no agent is
 * working; the operator's pauses follow, then the rollups of issues with no
 * row at all ("Other workspace status"). Presentational (D-12).
 */
import type { ReactNode } from 'react';
import { Pause } from 'lucide-react';
import type { AgentSnapshot } from '@overdeck/contracts';
import type { AgentsWorking, WorkingRow } from '../../../lib/selectors/agentsWorking';
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';
import type { SimpleSecondarySections } from '../../../lib/simple/needsYouCards';
import { FIX_FINDINGS_MESSAGE } from '../../../lib/simple/strings';
import { useSimpleActions } from '../../../lib/simple/useSimpleActions';
import { navigateToIssue, relativeTime } from '../../AgentPillPopoverRow';
import { HomeSection } from '../sheet/HomeSection';
import { HomeSubgroup } from '../sheet/HomeSubgroup';
import { RowDot } from '../sheet/HomeRow';
import { RowButton } from '../sheet/RowButton';
import { ShowMore } from '../sheet/ShowMore';
import { TableHead, TableRow } from '../sheet/TableRow';
import { ADVANCED_GROUP_LIMIT, ADVANCED_WORKING_LIMIT } from '../sheet/sheetLimits';
import { agentLabel, openIssueTab, openPath } from './homeLinks';
import { agentsWorkingDetail, hasRollupContent, workingRoleWord, type WorkspaceRollup } from './workspaceRollups';

type Trouble = SimpleSecondarySections['trouble'][number];

function RollupBody({ rollup, now }: { rollup: WorkspaceRollup | undefined; now: number }) {
  if (!hasRollupContent(rollup)) {
    return <div className="list-meta px-3.5 pb-3 pt-1 text-[12.5px] text-muted-foreground @[760px]/home:pl-[124px]">No memory status yet.</div>;
  }
  const { status, observations, stats } = rollup;
  const latest = [...observations].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 3);
  return (
    <div className="list-meta px-3.5 pb-3.5 pt-1 text-[12.5px] text-body-foreground @[760px]/home:pl-[124px]">
      {status?.headline && <div><span className="font-medium text-foreground">Status:</span> {status.headline}</div>}
      {(status?.summary || rollup.issue.description) && (
        <p className="mt-1 text-muted-foreground">{status?.summary || rollup.issue.description}</p>
      )}
      {(stats.commits > 0 || stats.prs > 0) && (
        <p className="mt-1 text-xs text-muted-foreground">{stats.commits} commits · {stats.prs} PR</p>
      )}
      {latest.map((observation) => (
        <div key={observation.id} className="mt-2 border-l border-border pl-2.5">
          <div>{observation.summary}</div>
          <div className="text-xs text-muted-foreground">{relativeTime(observation.timestamp, now)}</div>
        </div>
      ))}
    </div>
  );
}

function DetailsRow({ testId, rollup, now, children }: { testId: string; rollup: WorkspaceRollup | undefined; now: number; children: ReactNode }) {
  return (
    <details data-testid={testId} className="group">
      {/* A click on a button in the summary is the button's own (HTML activation target rules), so it never folds or unfolds the row. */}
      <summary className="cursor-pointer list-none group-open:[&>div]:bg-muted [&::-webkit-details-marker]:hidden">
        {children}
      </summary>
      <RollupBody rollup={rollup} now={now} />
    </details>
  );
}

export function AdvancedWorkingSection({
  working,
  agentsById,
  issuesById,
  rollups,
  derivationsById,
  trouble,
  paused,
  now,
}: {
  working: AgentsWorking;
  agentsById: Record<string, AgentSnapshot>;
  /** Issue titles keyed by upper-case issue id. */
  issuesById: Map<string, { title: string }>;
  /** Keyed by upper-case issue id. */
  rollups: Map<string, WorkspaceRollup>;
  /** Keyed by lower-case issue id, as useHomeDerivations returns it. */
  derivationsById: Map<string, SimpleIssueDerivation>;
  trouble: SimpleSecondarySections['trouble'];
  paused: AgentSnapshot[];
  now: number;
}) {
  const actions = useSimpleActions();
  // D-6: an issue with an active pause renders only as its paused row.
  const pausedIssueIds = new Set(paused.map((agent) => agent.issueId?.toUpperCase()).filter((id): id is string => !!id));
  const activeTrouble = trouble.filter((t) => !pausedIssueIds.has(t.derivation.issue.identifier.toUpperCase()));
  const troubleById = new Map<string, Trouble>(activeTrouble.map((t) => [t.derivation.issue.identifier.toUpperCase(), t]));
  const rowIssueIds = new Set<string>();

  // Stuck → Recover; problems → today's "Tell it to fix them" nudge (FR-5).
  const nudge = (kind: Trouble['kind'], agentId: string | undefined) => (kind === 'stuck' ? (
    <RowButton disabled={!agentId || actions.recover.isPending} onClick={() => { if (agentId) actions.recover.mutate({ agentId }); }}>Recover</RowButton>
  ) : (
    <RowButton disabled={!agentId || actions.tell.isPending} onClick={() => { if (agentId) actions.tell.mutate({ agentId, message: FIX_FINDINGS_MESSAGE }); }}>
      Tell it to fix them
    </RowButton>
  ));

  const workingRows = working.rows.map((row: WorkingRow) => {
    const issueId = row.issueId?.toUpperCase();
    if (issueId) rowIssueIds.add(issueId);
    const agent = row.kind === 'agent' ? agentsById[row.id] : undefined;
    const derivation = issueId ? derivationsById.get(issueId.toLowerCase()) : undefined;
    const problem = issueId ? troubleById.get(issueId) : undefined;
    const title = (issueId && issuesById.get(issueId)?.title) || row.label;
    const word = derivation?.display.title ?? (row.kind === 'conversation' ? 'Conversation' : workingRoleWord(row.role));
    const open = row.kind === 'conversation'
      ? () => openPath(`/conv/${encodeURIComponent(row.id)}`)
      : issueId ? () => navigateToIssue(issueId) : undefined;
    return (
      <DetailsRow key={row.key} testId="advanced-working-row" rollup={issueId ? rollups.get(issueId) : undefined} now={now}>
        <TableRow
          lead={<RowDot tone={problem ? 'stuck' : 'live'} />}
          id={issueId ?? 'conv'}
          title={title}
          onOpen={open}
          peekIssueId={issueId}
          linkIssueId={row.kind === 'conversation' ? null : issueId}
          sub={problem ? <><span className="text-state-stuck">{word}</span> · Hit a problem</> : <span className="text-state-live">{word}</span>}
          who={agentLabel(agent)}
          when={agent?.startedAt ? relativeTime(agent.startedAt, now) : undefined}
          actions={(
            <>
              {problem && nudge(problem.kind, problem.derivation.primaryAgent?.id ?? agent?.id)}
              {issueId && row.kind === 'agent'
                ? <RowButton variant="quiet" onClick={() => openIssueTab(issueId, 'terminal', row.id)}>Terminal</RowButton>
                : open && <RowButton variant="quiet" onClick={open}>Open</RowButton>}
            </>
          )}
        />
      </DetailsRow>
    );
  });

  // Trouble with no working agent row gets its own row.
  const troubleRows = activeTrouble
    .filter((t) => !rowIssueIds.has(t.derivation.issue.identifier.toUpperCase()))
    .map(({ derivation: d, kind }) => {
      const issueId = d.issue.identifier.toUpperCase();
      rowIssueIds.add(issueId);
      const agent = d.primaryAgent;
      return (
        <DetailsRow key={`trouble:${issueId}`} testId="advanced-trouble-row" rollup={rollups.get(issueId)} now={now}>
          <TableRow
            lead={<RowDot tone="stuck" />}
            id={issueId}
            title={d.issue.title}
            onOpen={() => navigateToIssue(issueId)}
            peekIssueId={issueId}
            sub={<><span className="text-state-stuck">{d.display.title}</span> · Hit a problem{d.display.sentence ? ` · ${d.display.sentence}` : ''}</>}
            who={agentLabel(agent)}
            actions={(
              <>
                {nudge(kind, agent?.id)}
                {agent && <RowButton variant="quiet" onClick={() => openIssueTab(issueId, 'terminal', agent.id)}>Terminal</RowButton>}
              </>
            )}
          />
        </DetailsRow>
      );
    });

  const pausedRows = paused.map((agent) => {
    const issueId = agent.issueId?.toUpperCase();
    if (issueId) rowIssueIds.add(issueId);
    const derivation = issueId ? derivationsById.get(issueId.toLowerCase()) : undefined;
    const progress = derivation?.taskProgress;
    return (
      <DetailsRow key={`paused:${agent.id}`} testId="advanced-paused-row" rollup={issueId ? rollups.get(issueId) : undefined} now={now}>
        <TableRow
          lead={<Pause className="h-3 w-3 text-muted-foreground" aria-hidden />}
          id={issueId}
          title={(issueId && issuesById.get(issueId)?.title) || issueId || agent.id}
          onOpen={issueId ? () => navigateToIssue(issueId) : undefined}
          peekIssueId={issueId}
          sub={`${derivation ? `${derivation.display.title} · ` : ''}Paused by you${progress ? ` · task ${progress.completed} of ${progress.total}` : ''}`}
          who={agentLabel(agent)}
          when={agent.pausedAt ? relativeTime(agent.pausedAt, now) : undefined}
          actions={<RowButton disabled={actions.unpause.isPending} onClick={() => actions.unpause.mutate({ agentId: agent.id })}>Resume</RowButton>}
        />
      </DetailsRow>
    );
  });

  const otherRows = [...rollups.entries()]
    .filter(([issueId, rollup]) => !rowIssueIds.has(issueId) && hasRollupContent(rollup))
    .map(([issueId, rollup]) => (
      <DetailsRow key={`rollup:${issueId}`} testId="advanced-rollup-row" rollup={rollup} now={now}>
        <TableRow
          lead={<RowDot tone="waiting" />}
          id={issueId}
          title={rollup.status?.headline || rollup.issue.title}
          onOpen={() => navigateToIssue(issueId)}
          peekIssueId={issueId}
        />
      </DetailsRow>
    ));

  const count = working.count === 0
    ? '0 agents'
    : `${working.count} agent${working.count === 1 ? '' : 's'} · ${agentsWorkingDetail(working)}`;
  const busyRows = [...workingRows, ...troubleRows];

  return (
    <HomeSection
      id="home-working"
      title="Working now"
      count={paused.length > 0 ? `${count} · ${paused.length} paused` : count}
      link={{ label: 'Open Agents', onClick: () => openPath('/agents') }}
    >
      {busyRows.length === 0 ? (
        <div className="px-4 py-3.5 text-[13px] text-muted-foreground">No agents are working.</div>
      ) : (
        <>
          <TableHead what="Doing" who="Agent" when="Running" />
          <ShowMore rows={busyRows} limit={ADVANCED_WORKING_LIMIT} />
        </>
      )}
      {pausedRows.length > 0 && (
        <HomeSubgroup label="Paused" sub={`${pausedRows.length} · held on open issues`}>
          <ShowMore rows={pausedRows} limit={ADVANCED_GROUP_LIMIT} />
        </HomeSubgroup>
      )}
      {otherRows.length > 0 && (
        <HomeSubgroup label="Other workspace status" sub={String(otherRows.length)}>
          <ShowMore rows={otherRows} limit={ADVANCED_GROUP_LIMIT} />
        </HomeSubgroup>
      )}
    </HomeSection>
  );
}

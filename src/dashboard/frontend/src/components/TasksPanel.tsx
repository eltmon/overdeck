import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Circle, CheckCircle2, Clock, List, GitFork, ListTodo, RefreshCw, Loader2, Download, ChevronDown, ChevronRight } from 'lucide-react';
import { PlanMapViewer } from './xbrief/PlanMapViewer.js';
import type { XBriefItem, XBriefDocument } from './xbrief/types.js';
import { taskStatusBucket } from '../lib/taskStatus';
import { usePlanQuery } from './xbrief/usePlanQuery.js';
import { ReadFromLine, type DocumentPlace } from './xbrief/ReadFromLine';
import { LoadingBoundary } from './primitives/LoadingBoundary';

interface TaskTask {
  id: string;
  name?: string;
  title?: string;
  /** Raw xBRIEF item status ('planned' | 'running' | 'completed' | …); legacy beads values tolerated (PAN-2696). */
  status: string;
  labels: string[];
  blockedBy: string[];
  blocks: string[];
  createdAt: string;
  closedAt?: string;
}

interface TasksResponse {
  issueId: string;
  workspacePath: string;
  tasks: TaskTask[];
  readFrom?: DocumentPlace;
}

interface TasksPanelProps {
  issueId: string;
}

const VIEW_PREF_KEY = 'tasks-panel-view';

export function TasksPanel({ issueId }: TasksPanelProps) {
  const [view, setView] = useState<'list' | 'graph'>(() => {
    try {
      return (localStorage.getItem(VIEW_PREF_KEY) as 'list' | 'graph') ?? 'list';
    } catch {
      return 'list';
    }
  });

  const [selectedItem, setSelectedItem] = useState<XBriefItem | null>(null);

  const { data: tasksData, isLoading, refetch, isRefetching } = useQuery<TasksResponse>({
    queryKey: ['tasks', issueId],
    queryFn: async () => {
      const res = await fetch(`/api/issues/${issueId}/tasks`);
      if (!res.ok) throw new Error('Failed to fetch tasks');
      return res.json();
    },
    refetchInterval: 10000,
  });

  // Fetch the xBRIEF plan (also used to check if plan exists)
  const { data: planDoc } = usePlanQuery(issueId);
  const planHasItems = planDoc != null && (planDoc.plan?.items?.length ?? 0) > 0;

  const openTasks = tasksData?.tasks?.filter(t => taskStatusBucket(t.status) !== 'done') || [];
  const closedTasks = tasksData?.tasks?.filter(t => taskStatusBucket(t.status) === 'done') || [];

  function toggleView(next: 'list' | 'graph') {
    setView(next);
    setSelectedItem(null);
    try { localStorage.setItem(VIEW_PREF_KEY, next); } catch { /* ignore */ }
  }

  if (isLoading) {
    return (
      <div data-section="beads-panel" className="py-3 text-center text-muted-foreground text-xs">
        <LoadingBoundary label="Tasks" timeoutMs={8000}>
          <div>
            <Loader2 className="w-4 h-4 animate-spin mx-auto mb-1" />
            Loading tasks...
          </div>
        </LoadingBoundary>
      </div>
    );
  }

  return (
    <div data-section="beads-panel" className="space-y-2 p-4">
      {/* Header with counts and view toggle */}
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1">
            <Circle className="w-3 h-3 text-primary" />
            {openTasks.length} open
          </span>
          <span className="flex items-center gap-1">
            <CheckCircle2 className="w-3 h-3 text-success" />
            {closedTasks.length} closed
          </span>
        </div>
        <div className="flex items-center gap-1">
          {planHasItems && (
            <div className="flex items-center rounded border border-border overflow-hidden mr-1">
              <button
                onClick={() => toggleView('list')}
                className={`p-1 transition-colors ${view === 'list' ? 'bg-popover text-foreground' : 'hover:bg-popover/50 text-muted-foreground'}`}
                title="List view"
              >
                <List className="w-3 h-3" />
              </button>
              <button
                onClick={() => toggleView('graph')}
                className={`p-1 transition-colors ${view === 'graph' ? 'bg-popover text-foreground' : 'hover:bg-popover/50 text-muted-foreground'}`}
                title="DAG graph view"
              >
                <GitFork className="w-3 h-3" />
              </button>
            </div>
          )}
          {planHasItems && (
            <button
              onClick={() => {
                fetch(`/api/workspaces/${issueId}/plan`)
                  .then(res => res.json())
                  .then(data => {
                    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `${issueId.toLowerCase()}-plan.xbrief.json`;
                    a.click();
                    URL.revokeObjectURL(url);
                  });
              }}
              className="p-1 hover:bg-popover rounded transition-colors"
              title="Download xBRIEF plan (for xBRIEF Studio)"
            >
              <Download className="w-3 h-3" />
            </button>
          )}
          <button
            onClick={() => refetch()}
            disabled={isRefetching}
            className="p-1 hover:bg-popover rounded transition-colors"
            title="Refresh"
          >
            <RefreshCw className={`w-3 h-3 ${isRefetching ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      <ReadFromLine readFrom={tasksData?.readFrom} />

      {/* Graph view */}
      {view === 'graph' && planHasItems && (
        <div className="space-y-2">
          <div style={{ height: 320 }}>
            <PlanMapViewer
              issueId={issueId}
              onNodeClick={item => setSelectedItem(prev => prev?.id === item.id ? null : item)}
              className="rounded border border-border overflow-hidden"
            />
          </div>
          {selectedItem && planDoc && (
            <PlanItemDetail
              item={selectedItem}
              doc={planDoc}
              tasks={tasksData?.tasks ?? []}
            />
          )}
        </div>
      )}

      {/* List view — also shown when graph selected but no plan items */}
      {(view === 'list' || !planHasItems) && (
        <>
          {tasksData?.tasks && tasksData.tasks.length > 0 ? (
            <div className="space-y-1.5 max-h-64 overflow-y-auto">
              {openTasks.map((task) => (
                <TaskItem key={task.id} task={task} planDoc={planDoc ?? null} />
              ))}
              {closedTasks.map((task) => (
                <TaskItem key={task.id} task={task} planDoc={planDoc ?? null} />
              ))}
            </div>
          ) : (
            <div className="text-center py-4 text-muted-foreground text-xs">
              <ListTodo className="w-5 h-5 mx-auto mb-1 opacity-50" />
              <p>No tasks yet</p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

const AC_STATUS_ICONS: Record<string, { color: string; symbol: string }> = {
  completed:   { color: 'var(--success-foreground)', symbol: '✓' },
  in_progress: { color: 'var(--warning-foreground)', symbol: '●' },
  pending:     { color: 'var(--muted-foreground)', symbol: '○' },
  blocked:     { color: 'var(--muted-foreground)', symbol: '○' },
  cancelled:   { color: 'var(--muted-foreground)', symbol: '○' },
};

function legacyTaskTitle(planId: string, item: XBriefItem): string {
  return `${planId}: ${item.title}`.toLowerCase();
}

function findPlanItemForTask(task: TaskTask, doc: XBriefDocument): XBriefItem | undefined {
  return doc.plan.items.find(item => item.id === task.id)
    ?? doc.plan.items.find(item =>
      legacyTaskTitle(doc.plan.id, item) === (task.title || task.name || '').toLowerCase()
    );
}

function findTaskForPlanItem(item: XBriefItem, doc: XBriefDocument, tasks: TaskTask[]): TaskTask | undefined {
  return tasks.find(task => task.id === item.id)
    ?? tasks.find(task =>
      (task.title || task.name || '').toLowerCase() === legacyTaskTitle(doc.plan.id, item)
    );
}

function TaskItem({ task, planDoc }: { task: TaskTask; planDoc: XBriefDocument | null }) {
  const [expanded, setExpanded] = useState(false);
  const statusBucket = taskStatusBucket(task.status);
  const planItem = planDoc ? findPlanItemForTask(task, planDoc) : undefined;
  const acs = (planItem?.items ?? planItem?.subItems ?? []).filter(s => s.metadata?.kind === 'acceptance_criterion');
  const completedAcs = acs.filter(s => s.status === 'completed').length;
  const hasACs = acs.length > 0;

  return (
    <div
      data-status-bucket={statusBucket}
      className={`rounded border text-xs ${
        statusBucket === 'working'
          ? 'border-activity/40 bg-activity/5'
          : 'border-border bg-card/50'
      }`}
    >
      <div className="flex items-start gap-2 p-2">
        {statusBucket === 'working' ? (
          <Loader2 className="w-3.5 h-3.5 text-activity animate-spin mt-0.5 shrink-0" />
        ) : statusBucket === 'done' ? (
          <CheckCircle2 className="w-3.5 h-3.5 text-success mt-0.5 shrink-0" />
        ) : (
          <Circle className="w-3.5 h-3.5 text-muted-foreground mt-0.5 shrink-0" />
        )}
        <div className="flex-1 min-w-0">
          <div className={`break-words leading-tight ${statusBucket === 'done' ? 'text-muted-foreground' : 'text-foreground'}`}>
            {task.title || task.name || task.id}
          </div>
          <div className="flex flex-wrap items-center gap-1 mt-1">
            {task.labels.map((label) => (
              <span
                key={label}
                className={`text-[9px] px-1 py-0.5 rounded ${
                  label.startsWith('difficulty:')
                    ? label.includes('easy') ? 'badge-bg-success text-success' :
                      label.includes('medium') ? 'badge-bg-warning text-warning' :
                      label.includes('hard') ? 'badge-bg-destructive text-destructive' :
                      'bg-popover text-foreground'
                    : 'bg-popover text-foreground'
                }`}
              >
                {label}
              </span>
            ))}
            {/* AC count badge */}
            {hasACs && (
              <span className="text-[9px] px-1 py-0.5 rounded border border-primary/30 badge-bg-primary text-primary font-semibold">
                {completedAcs}/{acs.length} AC
              </span>
            )}
          </div>
          {task.blockedBy.length > 0 && (
            <div className="flex items-center gap-1 mt-1 text-[9px] text-warning">
              <Clock className="w-2.5 h-2.5" />
              Blocked by: {task.blockedBy.join(', ')}
            </div>
          )}
        </div>
        {/* Expand/collapse chevron */}
        {hasACs && (
          <button
            onClick={() => setExpanded(prev => !prev)}
            className="shrink-0 text-muted-foreground hover:text-foreground transition-colors mt-0.5"
            title={expanded ? 'Collapse acceptance criteria' : 'Expand acceptance criteria'}
          >
            {expanded
              ? <ChevronDown className="w-3 h-3" />
              : <ChevronRight className="w-3 h-3" />}
          </button>
        )}
      </div>
      {/* Expandable AC section */}
      {hasACs && expanded && (
        <div className="px-2 pb-2 space-y-1 border-t border-border/50 pt-1.5">
          {acs.map(ac => {
            const icon = AC_STATUS_ICONS[ac.status] ?? AC_STATUS_ICONS.pending;
            return (
              <div key={ac.id} className="flex items-start gap-1.5 text-[10px] text-muted-foreground">
                <span style={{ color: icon.color, fontSize: 7, marginTop: 2, flexShrink: 0 }}>{icon.symbol}</span>
                <span className="min-w-0 flex-1 leading-tight break-words">{ac.title}</span>
                <span
                  className="shrink-0 font-mono text-[9px] text-muted-foreground"
                  data-subitem-status={ac.status}
                >
                  {ac.status.replaceAll('_', ' ')}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── PlanItemDetail — shows narrative, ACs, task status, blockers/dependents ──

interface PlanItemDetailProps {
  item: XBriefItem;
  doc: XBriefDocument;
  tasks: TaskTask[];
}

function PlanItemDetail({ item, doc, tasks }: PlanItemDetailProps) {
  const matchedTask = findTaskForPlanItem(item, doc, tasks);

  // All incoming edges (this item is the target)
  const incomingEdges = doc.plan.edges.filter(e => e.to === item.id);
  // All outgoing edges (this item is the source)
  const outgoingEdges = doc.plan.edges.filter(e => e.from === item.id);

  const itemById = (id: string) => doc.plan.items.find(i => i.id === id);

  const acs = (item.items ?? item.subItems ?? []).filter(s => s.metadata?.kind === 'acceptance_criterion');
  const completedAcs = acs.filter(s => s.status === 'completed').length;

  // All narrative fields (not just Action)
  const narrativeEntries = item.narrative ? Object.entries(item.narrative) : [];

  return (
    <div className="p-2 rounded border border-border bg-card/50 text-xs space-y-2">
      {/* Title + meta row */}
      <div className="flex items-start justify-between gap-2">
        <div className="font-medium text-foreground leading-snug">{item.title}</div>
        <div className="flex items-center gap-1 shrink-0">
          {item.metadata?.difficulty && (
            <span className="bg-popover text-muted-foreground px-1 py-0.5 rounded text-[9px] uppercase">
              {item.metadata.difficulty}
            </span>
          )}
          {item.priority && (
            <span className="bg-popover text-muted-foreground px-1 py-0.5 rounded text-[9px] uppercase">
              {item.priority}
            </span>
          )}
        </div>
      </div>

      {/* Task status */}
      {matchedTask && (
        <div className="flex items-center gap-1 text-[10px]">
          {taskStatusBucket(matchedTask.status) === 'done'
            ? <CheckCircle2 className="w-3 h-3 text-success shrink-0" />
            : <Circle className="w-3 h-3 text-primary shrink-0" />}
          <span className="text-muted-foreground">
            Task: {matchedTask.status} ({matchedTask.id})
          </span>
        </div>
      )}

      {/* Narrative fields */}
      {narrativeEntries.map(([key, value]) => value ? (
        <div key={key} className="space-y-0.5">
          <div className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground">{key}</div>
          <div className="text-muted-foreground leading-relaxed">{value}</div>
        </div>
      ) : null)}

      {/* Acceptance criteria with progress counter */}
      {acs.length > 0 && (
        <div className="space-y-0.5">
          <div className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground">
            Criteria ({completedAcs}/{acs.length} met)
          </div>
          {acs.map(s => (
            <div key={s.id} className="flex items-start gap-1 text-[10px] text-muted-foreground">
              {s.status === 'completed'
                ? <CheckCircle2 className="w-3 h-3 text-success shrink-0 mt-0.5" />
                : <Circle className="w-3 h-3 text-muted-foreground shrink-0 mt-0.5" />}
              {s.title}
            </div>
          ))}
        </div>
      )}

      {/* Edge context — all incoming/outgoing edges */}
      {(incomingEdges.length > 0 || outgoingEdges.length > 0) && (
        <div className="space-y-0.5">
          <div className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground">Dependencies</div>
          {incomingEdges.map((e, i) => {
            const source = itemById(e.from);
            return source ? (
              <div key={`in-${i}`} className="text-[10px] text-muted-foreground">
                <span className="text-primary/80">← {e.type}</span>
                {' '}{source.title}
              </div>
            ) : null;
          })}
          {outgoingEdges.map((e, i) => {
            const target = itemById(e.to);
            return target ? (
              <div key={`out-${i}`} className="text-[10px] text-muted-foreground">
                <span className="text-warning/80">→ {e.type}</span>
                {' '}{target.title}
              </div>
            ) : null;
          })}
        </div>
      )}
    </div>
  );
}

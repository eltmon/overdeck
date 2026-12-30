import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2 } from 'lucide-react';
import { useWorkspaceQuery } from './ZoneCOverviewTabs/queries';
import { UatStackStatus, getUatStackSummary } from './UatStackStatus';
import { allUatActions, isStackPending, type UatAction, type UatActionId } from './uat-actions';
import { createUatActionHandler } from './ProjectTree/uat-action-handlers';
import { StartAppButton, useStartApp } from './StartAppButton';
import { useIssueActions } from '../IssueActionMenu/useIssueActions';

/**
 * UatEnvironmentPanel — the part "Test stack" of an issue's Overview (PAN-8031):
 * the app that the operator opens to try the work, with the API and the other
 * services beside it, the state and the containers of the stack behind them,
 * every stack action of that state as a button, and "Rebuild & start" of the
 * issue's action list (PAN-8084). A stopped app has "Start and open the app" in the
 * place of its link. While the server works on the stack, or a press has not
 * returned, all buttons are disabled.
 *
 * Reads the workspace endpoint through useWorkspaceQuery so it shares the
 * ['workspace', issueId] cache key with the other views instead of adding a poll.
 */
const DEFAULT_BUTTON_CLASS = 'inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-border px-2 py-0.5 text-[11px] text-muted-foreground transition-colors disabled:cursor-not-allowed disabled:opacity-60 hover:bg-accent';

function actionButtonClass(action: UatAction): string {
  if (action.tone === 'primary')
    return 'inline-flex items-center gap-1 rounded-[var(--radius-sm)] border badge-border-info badge-bg-info px-2 py-0.5 text-[11px] font-medium text-info-foreground transition-colors disabled:cursor-not-allowed disabled:opacity-60 hover:border-info';
  if (action.tone === 'danger')
    return 'inline-flex items-center gap-1 rounded-[var(--radius-sm)] border badge-border-destructive px-2 py-0.5 text-[11px] text-destructive-foreground transition-colors disabled:cursor-not-allowed disabled:opacity-60 hover:border-destructive';
  return DEFAULT_BUTTON_CLASS;
}

const SERVICE_LINK_CLASS = 'inline-flex items-center gap-1 text-[12px] text-info-foreground hover:underline';

const withoutSlash = (url?: string) => url?.replace(/\/+$/, '');

const APP_BOX_CLASS = 'flex items-center gap-2 rounded-[var(--radius-sm)] border px-3 py-2 text-[13px]';

export function UatEnvironmentPanel({ issueId, className = '' }: { issueId: string; className?: string }) {
  const ws = useWorkspaceQuery(issueId).data;
  const queryClient = useQueryClient();
  const [pressedId, setPressedId] = useState<UatActionId | null>(null);
  const startApp = useStartApp(issueId, ws?.frontendUrl);
  const rebuildAndStart = useIssueActions(issueId).all.find((view) => view.action.key === 'rebuildAndStart');
  if (!ws?.exists) return null;

  const pending = isStackPending(ws);
  const summary = getUatStackSummary({ containers: ws.containers, stackHealth: ws.stackHealth, pending });
  // The app and the API have their own links; a service may repeat one of them.
  const shownUrls = [withoutSlash(ws.frontendUrl), withoutSlash(ws.apiUrl)];
  const otherServices = (ws.services ?? []).filter(
    (service): service is { name: string; url: string } => !!service.url && !shownUrls.includes(withoutSlash(service.url)),
  );
  const rebuild = rebuildAndStart && (rebuildAndStart.enabled || rebuildAndStart.blockedOffline) ? rebuildAndStart : null;
  if (!ws.frontendUrl && !ws.apiUrl && !summary && otherServices.length === 0 && !rebuild) return null;

  const displayUrl = ws.frontendUrl?.replace(/^https?:\/\//, '');
  // A never-built stack has no route behind the URLs — render them inert so we
  // don't advertise links that 404.
  const linksLive = summary?.state !== 'absent';
  const appStopped = (ws.stackHealth?.reclaimed?.length ?? 0) > 0 || summary?.state === 'stopped';
  const busy = pending || pressedId !== null || startApp.pending || rebuild?.isPending === true;

  const runAction = (action: UatAction) => {
    setPressedId(action.id);
    // The handler shows its own errors and never rejects.
    void createUatActionHandler({ issueId, workspace: ws, queryClient })(action).then(() => setPressedId(null));
  };

  const stackActions = summary ? allUatActions(summary.state) : [];
  // "Remove workspace" stays last.
  const removeAt = stackActions.findIndex((action) => action.id === 'reap');
  const buttons = stackActions.map((action) => (
    <button
      key={action.id}
      type="button"
      disabled={busy}
      data-testid={`uat-panel-action-${action.id}`}
      className={actionButtonClass(action)}
      onClick={() => runAction(action)}
    >
      {pressedId === action.id ? <Loader2 aria-hidden className="h-3 w-3 animate-spin" /> : null}
      {action.label}
    </button>
  ));
  if (rebuild) {
    buttons.splice(removeAt === -1 ? buttons.length : removeAt, 0, (
      <button
        key={rebuild.action.key}
        type="button"
        disabled={busy || rebuild.blockedOffline}
        title={rebuild.blockedOffline ? rebuild.disabledReason : rebuild.action.description}
        className={DEFAULT_BUTTON_CLASS}
        onClick={rebuild.invoke}
      >
        {rebuild.isPending ? <Loader2 aria-hidden className="h-3 w-3 animate-spin" /> : null}
        {rebuild.action.label}
      </button>
    ));
  }

  return (
    <section
      data-section="UatEnvironmentPanel"
      data-testid="drawer-details-test-stack"
      aria-busy={busy}
      className={className}
    >
      <h3 className="mb-[8px] text-[13px] font-semibold text-foreground">Test stack</h3>
      <div className="space-y-[8px]">
        {!ws.frontendUrl ? null : appStopped ? (
          <StartAppButton issueId={issueId} frontendUrl={ws.frontendUrl} pending={startApp.pending} disabled={busy} onStart={startApp.start} />
        ) : linksLive ? (
          <a
            href={ws.frontendUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={`Open ${ws.frontendUrl} to try this work`}
            className={`${APP_BOX_CLASS} badge-border-info badge-bg-info font-medium text-info-foreground transition-colors hover:border-info`}
          >
            <span className="min-w-0 truncate font-mono">{displayUrl}</span>
            <ExternalLink aria-hidden className="ml-auto h-3.5 w-3.5 shrink-0" />
          </a>
        ) : (
          <div
            title="This will be the address of the app once the stack is built"
            className={`${APP_BOX_CLASS} border-border text-muted-foreground`}
          >
            <span className="min-w-0 truncate font-mono">{displayUrl}</span>
          </div>
        )}
        {linksLive && !appStopped && (ws.apiUrl || otherServices.length > 0) ? (
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {ws.apiUrl ? (
              <a href={ws.apiUrl} target="_blank" rel="noopener noreferrer" className={SERVICE_LINK_CLASS}>
                API <ExternalLink aria-hidden className="h-3 w-3" />
              </a>
            ) : null}
            {otherServices.map((service) => (
              <a
                key={`${service.name} ${service.url}`}
                href={service.url}
                target="_blank"
                rel="noopener noreferrer"
                className={SERVICE_LINK_CLASS}
              >
                {service.name} <ExternalLink aria-hidden className="h-3 w-3" />
              </a>
            ))}
          </div>
        ) : null}
        {/* What the folded "Stack" line of the Workspace part held (PAN-8084). */}
        <div data-section="StackDrawer" className="space-y-[8px]">
          {/* The addresses are above, so they are not repeated here. */}
          <UatStackStatus containers={ws.containers} stackHealth={ws.stackHealth} pending={pending} density="full" />
          {buttons.length > 0 ? <div className="flex flex-wrap items-center gap-1.5">{buttons}</div> : null}
        </div>
      </div>
    </section>
  );
}

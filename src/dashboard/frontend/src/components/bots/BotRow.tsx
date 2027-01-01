/**
 * PAN-6218 WI-7: one row of the Bots page, for one bot platform.
 *
 * The row shows, by display precedence (D-15): a pending request with the in-row approval
 * (FR-7), else the flow's panel (turning on, failed, address copied, prompt copied, approved),
 * else its connections behind Manage (FR-8), else its cost line. Approve and Deny call the same
 * client functions the Needs-you cards call, so there is one approval path; the request leaves
 * only when its query refetches (no optimistic hide). A viewer that is not this machine's
 * browser (D-16) sees the rows with no buttons.
 * PAN-6365: each sign-in's client gets Send a task and Tasks in Manage (`BotTaskControls`).
 * PAN-8187: Manage names the managed bots a sign-in may ask (`authority-review.tsx` changes that).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Loader2, Plug, X } from 'lucide-react';
import { mcpClientLabel } from '@overdeck/contracts';

import { useNow } from '../../hooks/useNow';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { openSettingsSection } from '../../lib/settingsSection';
import { useConfirm } from '../DialogProvider';
import {
  apiError,
  decideMcpSignIn,
  expiresInText,
  isOk,
  MCP_OAUTH_APPROVALS_QUERY_KEY,
  MCP_SIGN_INS_QUERY_KEY,
  revokeMcpSignIn,
  type ApiResult,
} from '../Settings/anywhere/anywhereApi';
import {
  BOT_PLATFORMS,
  GROK_BOT_PUBLIC_LIVE_STATUS,
  grokBotSteps,
  HOSTED_APP_DEFAULT_NAME,
  HOSTED_APPS,
  hostedAppSteps,
  isHostedApp,
  oauthIssueCommand,
  xaiExample,
  type BotPlatform,
} from '../Settings/anywhere/botSnippets';
import { BotTasksSetup } from '../Settings/anywhere/BotTasksSetup';
import { HostedAppActions } from '../Settings/anywhere/HostedAppActions';
import {
  BOTS_ACCESS_REQUESTS_QUERY_KEY,
  BOTS_CONNECTORS_QUERY_KEY,
  decideConnectorAccessRequest,
  removeConnector,
} from '../Settings/anywhere/botsApi';
import { writeClipboard } from '../Settings/anywhere/connectMessage';
import formStyles from '../shared/ModalForm.module.css';
import type { BotConnection, BotPending, BotRowGroup } from './botAttribution';
import {
  ACCESS_LEVEL_TEXT,
  ACCESS_LEVELS,
  appName,
  BOT_ROW_TEXT,
  connectAction,
  costLine,
  levelOfScopes,
  scopesForLevel,
  type AccessLevel,
  type MachineFacts,
  type OfferedAccessLevel,
} from './botModel';
import { connectedText, COPY_FAILED, STEP_ANNOUNCEMENTS, useBotsFlowStore, type Flow, type FlowStep } from './botsFlowStore';
import { BotTaskControls, BotTaskDialogHost, useBotTaskState, type BotTaskState } from './BotTaskControls';
import { taskTargetFamilies } from './botTaskModel';
import { useManagedBotAuthority } from './managedBotAuthorityApi';

export interface BotRowProps {
  platform: BotPlatform;
  facts: MachineFacts;
  group: BotRowGroup;
  flow: Flow | undefined;
  /** D-16: a viewer that may not connect or manage bots. */
  forbidden: boolean;
  /** False until the machine's queries have loaded; Connect waits for it. */
  ready?: boolean;
  /** The connected client the address names. Its row opens Manage and takes the keyboard (PAN-8200). */
  client?: string | null;
  onConnect: (platform: BotPlatform) => void;
  onCancel: (platform: BotPlatform) => void;
  onRetry: (platform: BotPlatform) => void;
}

function labelOf(platform: BotPlatform): string {
  return BOT_PLATFORMS.find((entry) => entry.id === platform)?.label ?? platform;
}

function connectionName(connection: BotConnection): string {
  return connection.kind === 'connector' ? connection.row.name : connection.row.clientName;
}

function connectionLevel(connection: BotConnection): AccessLevel {
  if (connection.kind === 'sign-in' && connection.row.level in ACCESS_LEVEL_TEXT) return connection.row.level as AccessLevel;
  return levelOfScopes(connection.row.scopes);
}

type BadgeTone = 'need' | 'bad' | 'neutral' | 'done';

const BADGE_CLASS: Record<BadgeTone, string> = {
  need: 'badge-bg-warning badge-border-warning text-warning',
  bad: 'badge-bg-destructive badge-border-destructive text-destructive',
  neutral: 'badge-bg-muted border-border text-muted-foreground',
  done: 'badge-bg-success badge-border-success text-success',
};

function Badge({ tone, children }: { tone: BadgeTone; children: string }) {
  return (
    <span data-testid="bot-row-badge" className={`inline-flex h-5 items-center border px-1.5 text-xs font-medium ${BADGE_CLASS[tone]}`}>
      {children}
    </span>
  );
}

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className={formStyles.button} onClick={() => void writeClipboard(text).then(setCopied)}>
      {copied ? 'Copied' : label}
    </button>
  );
}

function WaitLine({ text }: { text: string }) {
  return <p className="mt-3 text-sm text-muted-foreground">{text}</p>;
}

function Block({ text, label }: { text: string; label?: string }) {
  return (
    <pre
      className="mt-2 max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-3 font-mono text-xs text-foreground"
      {...(label ? { role: 'region', 'aria-label': label, tabIndex: 0 } : {})}
    >
      {text}
    </pre>
  );
}

function StepIcon({ state }: { state: 'done' | 'live' | 'pending' | 'failed' }) {
  if (state === 'done') return <Check aria-hidden="true" className="h-4 w-4 text-success" />;
  if (state === 'live') return <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin text-muted-foreground" />;
  if (state === 'failed') return <X aria-hidden="true" data-testid="bot-step-failed-icon" className="h-4 w-4 text-destructive" />;
  return <span aria-hidden="true" className="mx-1.5 h-1.5 w-1.5 rounded-full bg-muted-foreground/50" />;
}

const STEP_STATE_TEXT = { done: 'done', live: 'in progress', pending: 'not started', failed: 'failed' } as const;

function Steps({ current, failed }: { current: FlowStep; failed: boolean }) {
  return (
    <ol className="space-y-1.5">
      {([0, 1, 2] as const).map((step) => {
        if (failed && step > current) return null;
        const state = step < current ? 'done' : step === current ? (failed ? 'failed' : 'live') : 'pending';
        return (
          <li key={step} className="flex items-center gap-2 text-sm text-foreground">
            <span className="flex h-4 w-4 items-center justify-center">
              <StepIcon state={state} />
            </span>
            <span>{STEP_ANNOUNCEMENTS[step]}</span>
            <span className="sr-only">({STEP_STATE_TEXT[state]})</span>
          </li>
        );
      })}
    </ol>
  );
}

function AddressPanel({ platform, flow }: { platform: BotPlatform; flow: Flow }) {
  const url = flow.value ?? '';
  const app = appName(platform);
  return (
    <div>
      <p className="text-sm text-foreground">{flow.copied ? `The address is on your clipboard. Paste it in ${app}:` : COPY_FAILED}</p>
      <div className="mt-2 flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-card px-2 py-1.5 font-mono text-xs text-foreground">{url}</code>
        <CopyButton text={url} />
      </div>
      {isHostedApp(platform) && (
        <>
          <div className="mt-3">
            <HostedAppActions app={platform} url={url} name={HOSTED_APP_DEFAULT_NAME} />
          </div>
          <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm text-foreground">
            {hostedAppSteps({ app: platform, url, name: HOSTED_APP_DEFAULT_NAME })
              .slice(0, -1)
              .map((step) => (
                <li key={step}>{step}</li>
              ))}
          </ol>
          <p className="mt-2 text-xs text-muted-foreground">{HOSTED_APPS[platform].note}</p>
          <p className="mt-1 text-xs text-muted-foreground">{HOSTED_APPS[platform].liveStatus}</p>
          <div className="mt-3">
            <BotTasksSetup platform={platform} />
          </div>
        </>
      )}
      {platform === 'grok-bot' && (
        <>
          <ol aria-label="Grok Bot steps" className="mt-3 list-decimal space-y-1 pl-5 text-sm text-foreground">
            {grokBotSteps({ url, name: HOSTED_APP_DEFAULT_NAME })
              .slice(0, -1)
              .map((step) => (
                <li key={step}>{step}</li>
              ))}
          </ol>
          <p className="mt-2 text-sm text-foreground">Grok Bot signs in with OAuth on first use. Approve it here.</p>
          <p className="mt-1 text-xs text-muted-foreground">{GROK_BOT_PUBLIC_LIVE_STATUS}</p>
          <div className="mt-3">
            <BotTasksSetup platform={platform} />
          </div>
        </>
      )}
      {platform === 'xai-api' && (
        <>
          <Block text={oauthIssueCommand({ name: 'xAI API', level: 'read' })} />
          <Block text={xaiExample({ url })} />
        </>
      )}
      <WaitLine text={`Waiting for ${app} to sign in. You can leave this page.`} />
    </div>
  );
}

function PromptPanel({ platform, flow }: { platform: BotPlatform; flow: Flow }) {
  const label = labelOf(platform);
  const prompt = flow.value ?? '';
  return (
    <div>
      <p className="text-sm text-foreground">{flow.copied ? `The prompt is on your clipboard. Paste it into ${label}:` : COPY_FAILED}</p>
      <Block text={prompt} label={`Prompt for ${label}`} />
      <div className="mt-2 flex items-center gap-3">
        <CopyButton text={prompt} label={flow.copied ? 'Copy again' : 'Copy'} />
      </div>
      <WaitLine text={`Waiting for ${label} to sign in. You can leave this page.`} />
    </div>
  );
}

function ApprovalPanel({ platform, pending, forbidden }: { platform: BotPlatform; pending: BotPending; forbidden: boolean }) {
  const queryClient = useQueryClient();
  const markDecided = useBotsFlowStore((state) => state.markDecided);
  const now = useNow();
  const [level, setLevel] = useState<OfferedAccessLevel>('read');
  const [mcpCode, setMcpCode] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = labelOf(platform);
  const app = appName(platform);
  const isConnector = pending.kind === 'connector-request';
  const name = pending.kind === 'connector-request' ? pending.row.name : pending.row.clientName;
  // Display only: `name` stays the raw client name, which markDecided matches against the server's connection.
  const title = isConnector ? name : mcpClientLabel(name);
  // PAN-6231: a connector-request shows its pairing code; an MCP sign-in no longer does — the
  // operator types the code the client's own page shows (see the MCP branch below).
  const connectorCode = pending.kind === 'connector-request' ? pending.row.code : null;
  const mcpApproval = pending.kind === 'mcp-approval' ? pending.row : null;

  async function decide(decision: 'approve' | 'deny') {
    setSending(true);
    setError(null);
    // Stamped before the request: the connection the approval waits for is created after it (D-15a).
    const at = Date.now();
    // No `finally`: the React Compiler skips a component that uses one.
    let failure: string | null = null;
    try {
      const result: ApiResult<object> = isConnector
        ? await decideConnectorAccessRequest(pending.row.id, decision, decision === 'approve' ? scopesForLevel(level) : undefined)
        : await decideMcpSignIn(pending.row.id, decision, decision === 'approve' ? level : undefined, decision === 'approve' ? mcpCode : undefined);
      if (!isOk(result)) failure = `HTTP ${result.status}: ${apiError(result)}`;
    } catch {
      failure = 'Could not reach the dashboard';
    }
    if (failure) setError(failure);
    else markDecided(platform, decision, { kind: isConnector ? 'connector' : 'sign-in', name }, at);
    await Promise.all(
      (isConnector
        ? [BOTS_ACCESS_REQUESTS_QUERY_KEY, BOTS_CONNECTORS_QUERY_KEY]
        : [MCP_OAUTH_APPROVALS_QUERY_KEY, MCP_SIGN_INS_QUERY_KEY]
      ).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    );
    setSending(false);
  }

  return (
    <div data-testid="bot-row-approval">
      <h3 className="text-sm font-medium text-foreground">{title} wants to connect</h3>
      {connectorCode !== null ? (
        <>
          <p className="mt-1 text-sm text-foreground">Approve only if {app} shows this code:</p>
          <p data-testid="bot-row-approval-code" className="my-1 font-mono text-2xl font-medium tracking-wider text-foreground">
            {connectorCode}
          </p>
        </>
      ) : (
        <>
          {/* PAN-6231: the operator types the code the client's own page shows. */}
          <p className="mt-1 text-sm text-foreground">
            Type the code {app} shows on its sign-in page. Approve only if you opened it yourself.
          </p>
          <input
            type="text"
            inputMode="text"
            autoComplete="off"
            aria-label="Code from the sign-in page"
            data-testid="bot-row-code-input"
            className="my-1 w-40 rounded border border-border bg-background px-2 py-1 font-mono text-lg tracking-wider text-foreground"
            placeholder="code"
            value={mcpCode}
            disabled={forbidden || sending}
            onChange={(event) => setMcpCode(event.target.value)}
          />
          {mcpApproval && (
            <p data-testid="bot-row-origin" className="text-xs text-muted-foreground">
              {mcpApproval.ingress === 'funnel' ? 'Over Tailscale Funnel'
                : mcpApproval.ingress === 'relay' ? 'Over the overdeck.ai relay'
                : mcpApproval.ingress === 'gateway' ? 'Over the shared address'
                // PAN-6283: "this machine" needs proof; an unproven direct caller is "another device".
                : mcpApproval.fromThisMachine === true ? 'From this machine' : 'From another device'}
              {mcpApproval.clientIp && mcpApproval.clientIp !== 'unknown' ? ` (${mcpApproval.clientIp})` : ''}
            </p>
          )}
        </>
      )}
      <p className="text-xs text-muted-foreground">
        Asked {formatRelativeTime(pending.row.createdAt, now)} · expires {expiresInText(pending.row.expiresAt, now)}
      </p>
      <fieldset className="mt-3 space-y-2" disabled={forbidden || sending}>
        <legend className="mb-2 text-sm font-medium text-foreground">{label} may</legend>
        {ACCESS_LEVELS.map((choice) => (
          <label key={choice.level} className={formStyles.choice}>
            <input type="radio" name={`bot-access-${platform}`} value={choice.level} checked={level === choice.level} onChange={() => setLevel(choice.level)} />
            <span>
              <span className={formStyles.choiceTitle}>{choice.title}</span>
              <span className={`${formStyles.hint} block`}>{choice.consequence}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {!forbidden && (
        <div className="mt-3 flex gap-2">
          <button type="button" className={formStyles.button} disabled={sending} onClick={() => void decide('deny')}>
            Deny
          </button>
          <button type="button" className={formStyles.primaryButton} disabled={sending || (mcpApproval !== null && mcpCode.trim() === '')} onClick={() => void decide('approve')}>
            Approve
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** Which managed bots this connected bot may ask for work. Being connected alone allows none. */
function MayAskBots({ clientId }: { clientId: string }) {
  const { data } = useManagedBotAuthority({ load: false });
  const names = data?.grants.filter(({ principal }) => principal.kind === 'bot' && principal.id === clientId)
    .map(({ botId }) => data.bots.find((bot) => bot.id === botId)?.name ?? botId);
  return names?.length ? <span className="block text-xs text-muted-foreground">May ask {names.join(', ')}</span> : null;
}

function ManagePanel({ connections, forbidden, taskState }: { connections: BotConnection[]; forbidden: boolean; taskState: BotTaskState }) {
  const queryClient = useQueryClient();
  const targets = taskTargetFamilies(connections);
  const confirm = useConfirm();
  const announce = useBotsFlowStore((state) => state.announce);
  const now = useNow();
  const [error, setError] = useState<string | null>(null);

  async function disconnect(connection: BotConnection) {
    const name = connectionName(connection);
    const ok = await confirm({
      title: `Disconnect ${name}?`,
      // PAN-7699: a connector that no longer runs cannot delete its own record on overdeck.ai.
      message: connection.kind === 'connector'
        ? 'It loses access to this machine at once. If the bot no longer runs, also revoke it on your account page: account.overdeck.ai/account'
        : 'It loses access to this machine at once.',
      confirmLabel: 'Disconnect',
      variant: 'destructive',
    });
    if (!ok) return;
    setError(null);
    let failure: string | null = null;
    try {
      const result: ApiResult<object> =
        connection.kind === 'connector' ? await removeConnector(connection.row.id) : await revokeMcpSignIn(connection.row.familyId);
      if (!isOk(result)) failure = `HTTP ${result.status}: ${apiError(result)}`;
    } catch {
      failure = 'Could not reach the dashboard';
    }
    if (failure) setError(failure);
    else announce(`${name} is disconnected.`);
    await queryClient.invalidateQueries({ queryKey: connection.kind === 'connector' ? BOTS_CONNECTORS_QUERY_KEY : MCP_SIGN_INS_QUERY_KEY });
  }

  return (
    <div data-testid="bot-row-manage">
      <ul className="divide-y divide-border">
        {connections.map((connection) => {
          const key = connection.kind === 'connector' ? connection.row.id : connection.row.familyId;
          const lastUsed = connection.row.lastUsedAt ? `last used ${formatRelativeTime(connection.row.lastUsedAt, now)}` : 'not used yet';
          return (
            <li key={key} className="py-2">
              <div className="flex items-center justify-between gap-3">
                <span className="min-w-0">
                  <span className="block text-sm text-foreground">{connectionName(connection)}</span>
                  <span className="block text-xs text-muted-foreground">
                    {ACCESS_LEVEL_TEXT[connectionLevel(connection)]} · {lastUsed}
                  </span>
                  {connection.kind === 'sign-in' && <MayAskBots clientId={connection.row.clientId} />}
                </span>
                {!forbidden && (
                  <button type="button" className={formStyles.button} onClick={() => void disconnect(connection)}>
                    Disconnect
                  </button>
                )}
              </div>
              {!forbidden && connection.kind === 'sign-in' && targets.has(connection.row.familyId) && (
                <BotTaskControls signIn={connection.row} state={taskState} />
              )}
            </li>
          );
        })}
      </ul>
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

export function BotRow({ platform, facts, group, flow, forbidden, ready = true, client = null, onConnect, onCancel, onRetry }: BotRowProps) {
  const now = useNow();
  const justConnected = useBotsFlowStore((state) => state.connected[platform] === true);
  const [manageOpen, setManageOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const label = labelOf(platform);
  const pending = group.pending[0];
  const connections = group.connections;
  // Owned by the row, not by Manage: an approval that replaces the panel keeps the dialog and its draft.
  const taskState = useBotTaskState();
  const connected = connections.length > 0;
  const phase = flow?.phase;
  const isNamed = client !== null && connections.some((connection) => connection.kind === 'sign-in' && connection.row.clientId === client);
  const [shownFor, setShownFor] = useState<string | null>(null);
  // Once for each address: the person can close it again.
  if (isNamed && shownFor !== client) {
    setShownFor(client);
    setManageOpen(true);
  }
  useEffect(() => {
    if (!isNamed) return;
    panelRef.current?.scrollIntoView?.({ block: 'center' });
    panelRef.current?.focus({ preventScroll: true });
  }, [isNamed, client]);

  // A flow that starts or moves on takes focus, so the next thing to read or do is where the focus is.
  useEffect(() => {
    if (phase) panelRef.current?.focus();
  }, [phase]);

  let badge: { tone: BadgeTone; text: string } | null = null;
  if (pending) badge = { tone: 'need', text: 'Needs you' };
  else if (phase === 'failed') badge = { tone: 'bad', text: 'Failed' };
  else if (phase === 'address' || phase === 'prompt') badge = { tone: 'neutral', text: 'Waiting for sign-in' };
  else if (connected) badge = { tone: 'done', text: 'Connected' };

  let meta = costLine(platform, facts);
  if (connected && !phase) {
    const newest = connections.reduce((a, b) => (Date.parse(b.row.createdAt) > Date.parse(a.row.createdAt) ? b : a));
    meta = `${ACCESS_LEVEL_TEXT[connectionLevel(newest)]} · connected ${formatRelativeTime(newest.row.createdAt, now)}`;
  }

  let button: { text: string; onClick: () => void; expanded?: boolean; disabled?: boolean } | null = null;
  if (flow) button = { text: 'Cancel', onClick: () => onCancel(platform) };
  else if (pending) button = null; // The approval's own Deny answers it.
  else if (connected) button = { text: 'Manage', onClick: () => setManageOpen((open) => !open), expanded: manageOpen };
  else button = { text: connectAction(platform, facts).label, onClick: () => onConnect(platform), disabled: !ready };

  let panel: ReactNode = null;
  // Keyed by request: when the first of two queued requests is decided, the next one opens with
  // its own state (read checked, no error), never the level chosen for the previous one.
  if (pending) panel = <ApprovalPanel key={pending.row.id} platform={platform} pending={pending} forbidden={forbidden} />;
  else if (flow?.phase === 'progress') panel = <Steps current={flow.step} failed={false} />;
  else if (flow?.phase === 'failed') {
    panel = (
      <div data-testid="bot-row-failed">
        <Steps current={flow.failedStep ?? flow.step} failed />
        {flow.error && <p className="mt-2 text-sm text-destructive">{flow.error}</p>}
        {flow.machineAfter && <p className="mt-1 text-sm text-foreground">{flow.machineAfter}</p>}
        {!forbidden && (
          <div className="mt-3 flex gap-2">
            <button type="button" className={formStyles.primaryButton} onClick={() => onRetry(platform)}>
              Try again
            </button>
            {platform !== 'claude' && (
              <button type="button" className={formStyles.button} onClick={() => openSettingsSection('anywhere')}>
                Use Tailscale Funnel
              </button>
            )}
          </div>
        )}
      </div>
    );
  } else if (flow?.phase === 'address') panel = <AddressPanel platform={platform} flow={flow} />;
  else if (flow?.phase === 'prompt') panel = <PromptPanel platform={platform} flow={flow} />;
  else if (flow?.phase === 'approved') {
    const text =
      flow.expect?.kind === 'sign-in'
        ? `Approved. Waiting for ${appName(platform)} to finish signing in.`
        : `Approved. Tell ${appName(platform)} to run the command again; it connects then.`;
    panel = <p className="text-sm text-foreground">{text}</p>;
  } else if (connected && manageOpen) panel = <ManagePanel connections={connections} forbidden={forbidden} taskState={taskState} />;
  else if (justConnected) panel = <p className="text-sm text-foreground">{connectedText(platform)}</p>;

  return (
    <li data-testid={`bot-row-${platform}`} className="grid grid-cols-[36px_minmax(0,1fr)_auto] items-start gap-x-3.5 gap-y-1 border-t border-border px-4 py-3.5 first:border-t-0">
      <span aria-hidden="true" className="flex h-9 w-9 items-center justify-center rounded-lg bg-card text-[15px] font-medium text-foreground">
        {platform === 'other-mcp' ? <Plug className="h-[18px] w-[18px]" /> : label.charAt(0)}
      </span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-medium text-foreground">{label}</h2>
          {badge && <Badge tone={badge.tone}>{badge.text}</Badge>}
        </div>
        <p className="text-sm text-muted-foreground">{BOT_ROW_TEXT[platform]}</p>
        <p data-testid="bot-row-meta" className="mt-0.5 text-xs text-muted-foreground">
          {meta}
        </p>
      </div>
      {button && !forbidden ? (
        <button
          type="button"
          className={formStyles.button}
          onClick={button.onClick}
          disabled={button.disabled}
          aria-label={`${button.text} ${label}`}
          {...(button.expanded === undefined ? {} : { 'aria-expanded': button.expanded })}
        >
          {button.text}
        </button>
      ) : (
        <span />
      )}
      {panel && (
        <div ref={panelRef} tabIndex={-1} data-testid="bot-row-panel" className="col-start-2 col-end-[-1] mt-2.5 border-t border-border pt-3 outline-none focus-visible:ring-1 focus-visible:ring-ring">
          {panel}
        </div>
      )}
      {!forbidden && <BotTaskDialogHost connections={connections} facts={facts} state={taskState} />}
    </li>
  );
}

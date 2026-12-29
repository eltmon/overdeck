/**
 * Remove a machine from the account page (PAN-4959 WI-7; PAN-7909).
 *
 * Two POSTs, like Delete account: the first shows what goes with the machine, the second removes it. The confirm
 * form carries the sentence that was shown; when what is attached differs, the question comes again (409).
 * Remove revokes the machine's device token first, then forgets it in the Directory DO, so a machine that
 * is offline right now cannot register again on its next hello (PAN-4959 D-3).
 */
import { devicePlatforms, revokeDevice } from '../devices.ts';
import { readDirectoryView, removeDirectoryMachine, type DirectoryMachine } from '../directory-view.ts';
import type { Handler, RequestContext } from '../env.ts';
import { html, redirect } from '../http.ts';
import { findActiveHostname } from '../mcp-hostnames.ts';
import { escapeHtml, layout } from '../pages.ts';
import { BROWSER_MACHINE_MARK, DIRECTORY_UNAVAILABLE_MESSAGE, lastSeenText, machineOrigin, REMOVE_NOTE, renderAccountPage } from './page.ts';
import { accountPath, machineHint, requireUserSession, type UserSession } from './session.ts';

export const MACHINE_GONE_MESSAGE = 'That machine is no longer in the directory.';
export const ONLINE_WARNING = 'This machine is online and in use. Removing it signs it out at once.';
export const NOTHING_ATTACHED_MESSAGE = 'Nothing else is connected to this machine.';
export const UNKNOWN_ATTACHED_MESSAGE =
  'This also disconnects every app connection, webhook address and Public MCP address of this machine. We could not read which ones it has.';
export const KEEP_APPS_MESSAGE =
  'To keep Linear, Slack or Google Chat, first connect it again on another machine in Settings → Anywhere → Integrations. The people you allowed stay.';
export const ATTACHED_CHANGED_MESSAGE = 'What is connected to this machine changed. Check it again.';

const PROVIDER_NAMES: Record<string, string> = { linear: 'Linear', slack: 'Slack', 'google-chat': 'Google Chat', jira: 'Jira' };
/** The providers whose connection moves by connecting the same workspace again from another machine (D-9). */
const MOVABLE_PROVIDERS = new Set(['linear', 'slack', 'google-chat']);

/** One connection as the question names it; an unknown provider is shown as it was sent. */
function connectionText({ provider, name }: { provider: string; name: string }): string {
  // A form post rewrites line breaks, so they would make the shown sentence differ from itself.
  const plain = name.replace(/\s+/g, ' ');
  return `${PROVIDER_NAMES[provider] ?? provider} (${provider === 'linear' ? 'workspace ' : ''}${plain})`;
}

/** The sentence about what goes with the machine. A view without the lists means unknown, never none (D-3). */
async function attachedSentence(rc: RequestContext, machine: DirectoryMachine): Promise<string> {
  const { connections, webhooks } = machine;
  if (connections === undefined || webhooks === undefined) return UNKNOWN_ATTACHED_MESSAGE;
  const hostname = await findActiveHostname(rc, machine.deviceId);
  const parts = connections.map(connectionText);
  if (webhooks > 0) parts.push(webhooks === 1 ? '1 webhook address' : `${webhooks} webhook addresses`);
  if (hostname !== null) parts.push(`the Public MCP address ${hostname.hostname}`);
  return parts.length === 0 ? NOTHING_ATTACHED_MESSAGE : `This also disconnects: ${parts.join(', ')}.`;
}

interface Question {
  session: UserSession;
  machine: DirectoryMachine;
  sentence: string;
  /** The `machine` value of the form, carried on to the confirm post, Cancel and the redirect. */
  hint: string | null;
  /** True when what is attached differs from what the confirm form showed. */
  changed?: boolean;
}

async function questionPage(rc: RequestContext, { session, machine, sentence, hint, changed = false }: Question): Promise<Response> {
  const title = `Remove ${machine.label}?`;
  const platform = (await devicePlatforms(rc, session.userId)).get(machine.deviceId);
  const origin = machineOrigin(platform, machine.addedAt);
  const facts = [...(origin ? [origin] : []), machine.online ? 'Online' : 'Offline', `Last seen ${lastSeenText(machine.lastSeenAt)}`];
  const movable = (machine.connections ?? []).some((c) => MOVABLE_PROVIDERS.has(c.provider));
  const action = `/account/machines/${encodeURIComponent(machine.environmentId)}/remove/confirm`;
  const body = [
    `<h1>${escapeHtml(title)}</h1>`,
    changed ? `<p class="warn">${escapeHtml(ATTACHED_CHANGED_MESSAGE)}</p>` : '',
    `<p>${escapeHtml(`${facts.join('. ')}.`)}</p>`,
    machine.environmentId === hint ? `<p>${escapeHtml(BROWSER_MACHINE_MARK)}</p>` : '',
    machine.online ? `<p class="warn">${escapeHtml(ONLINE_WARNING)}</p>` : '',
    `<p>${escapeHtml(sentence)}</p>`,
    movable ? `<p>${escapeHtml(KEEP_APPS_MESSAGE)}</p>` : '',
    `<p class="muted">${escapeHtml(REMOVE_NOTE)}</p>`,
    `<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="csrf" value="${escapeHtml(session.csrfToken)}">
<input type="hidden" name="shown" value="${escapeHtml(sentence)}">${hint === null ? '' : `\n<input type="hidden" name="machine" value="${escapeHtml(hint)}">`}
<button type="submit">Remove this machine</button>
</form>`,
    `<p><a href="${escapeHtml(accountPath(hint))}">Cancel</a></p>`,
  ];
  return html(layout(title, body.filter(Boolean).join('\n')), changed ? 409 : 200);
}

type Found = { ok: true; machine: DirectoryMachine } | { ok: false; response: Response };

/** The machine of the route, or the account page with 404 (not listed) or 503 (directory unavailable). */
async function findMachine(rc: RequestContext, session: UserSession, browserMachine: string | null): Promise<Found> {
  const view = await readDirectoryView(rc.env, session.userId);
  if (view === null) {
    return { ok: false, response: await renderAccountPage(rc, session, { error: DIRECTORY_UNAVAILABLE_MESSAGE, status: 503, browserMachine }) };
  }
  const machine = view.machines.find((m) => m.environmentId === rc.params.environmentId);
  if (!machine) return { ok: false, response: await renderAccountPage(rc, session, { error: MACHINE_GONE_MESSAGE, status: 404, browserMachine }) };
  return { ok: true, machine };
}

/** POST /account/machines/:environmentId/remove: shows the question; nothing is removed yet. */
export const removeMachine: Handler = async (req, rc) => {
  const user = await requireUserSession(req, rc);
  if (!user.ok) return user.response;
  const { session, form } = user;
  const hint = machineHint(form?.get('machine'));
  const found = await findMachine(rc, session, hint);
  if (!found.ok) return found.response;
  return questionPage(rc, { session, machine: found.machine, sentence: await attachedSentence(rc, found.machine), hint });
};

/** POST /account/machines/:environmentId/remove/confirm: removes what the question showed. */
export const confirmRemoveMachine: Handler = async (req, rc) => {
  const user = await requireUserSession(req, rc);
  if (!user.ok) return user.response;
  const { session, form } = user;
  const hint = machineHint(form?.get('machine'));
  const found = await findMachine(rc, session, hint);
  if (!found.ok) return found.response;
  const { machine } = found;
  const sentence = await attachedSentence(rc, machine);
  if (form?.get('shown') !== sentence) return questionPage(rc, { session, machine, sentence, hint, changed: true });
  await revokeDevice(rc, session.userId, machine.deviceId, 'user');
  const outcome = await removeDirectoryMachine(rc.env, session.userId, machine.environmentId);
  if (outcome === 'unavailable') return renderAccountPage(rc, session, { error: DIRECTORY_UNAVAILABLE_MESSAGE, status: 503, browserMachine: hint });
  return redirect(accountPath(hint), 303);
};

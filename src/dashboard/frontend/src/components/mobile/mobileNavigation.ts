/**
 * The addresses of the phone screens and the screen each one names (PAN-6051, PAN-7945). Kept apart
 * from `MobileApp.tsx` so the screens it renders can navigate without importing the shell.
 *
 * D-3 (PAN-2355) Deep links are query parameters on `/m`, never path segments: the static server 404s
 * a missing path with a file extension, so an id with a dot in a segment would break.
 *   /m, /m?tab=needs-you     → "Needs you", also when an older machine or notification sent it
 *   /m?subject=<id>          → "Needs you" with that subject's card open
 *   /m?tab=home              → Home, where a cold start opens (PAN-7945)
 *   /m?tab=to-approve        → messages of other people that wait for the owner (PAN-7881)
 *   /m?tab=to-approve&entry=<id> → that list with that message marked
 *   /m?tab=conversations     → conversation list, the tab Chats
 *   /m?conversation=<id>     → that conversation, full screen
 *   /m?tab=projects          → the tab Projects
 *   /m?tab=projects&project=<key> → that project's page
 *   /m?tab=tools             → the tab Tools
 *   /m?tab=usage             → plan usage, read-only (PAN-6058)
 *   /m/pipeline              → pipeline board (PAN-4661)
 *   /m/pipeline?issue=<id>[&event=<kind>&at=<iso>] → that issue's read-only sheet, full screen, with
 *     its What happened line (PAN-5219)
 *   /m/browser               → browser tab list, every owner (PAN-6051)
 *   /m/browser?conversation=<name> / ?issue=<id> → that owner's tabs
 *   /m/browser?tab=<tabId>   → that tab, full screen
 *   /m/browser?signIn=<id>   → the sign-in pages of that Needs-you entry, full screen (PAN-7797);
 *     `signIn` wins over `tab`
 *   /m/timelapse             → the projects with a codebase timelapse (PAN-6709)
 *   /m/timelapse?project=<key>[&issue=<id>] / ?workspace=<id>[&issue=<id>] → that timelapse, full
 *     screen; `workspace` wins over `project`, and `issue` is the sheet Back returns to
 *   /m/bots                  → the bots, rooms and folders (PAN-8200)
 *   /m/bots?<as /bots>       → that page of Bots; `/m/bots?bot=<id>&chat=<id>` is a chat, without the tab bar
 *   anything else            → Home
 * `pipeline`, `browser`, `timelapse` and `bots` are fixed path segments (no dot, no extension), so D-3 holds.
 *
 * An address only picks a screen. It starts no action, and it cannot pick a machine: the phone app
 * chooses that before it opens an address.
 */
import { parsePhoneIssueEvent, phoneIssueSheetPath, type BrowserTabOwner, type PhoneIssueEvent } from '@overdeck/contracts';

import { pushPhonePath, type PhoneAddress, type PhoneTab } from './phoneHistory';

/** PAN-6051: `/m/browser`, a tab's viewer or one owner's list. */
export function mobileBrowserPath(tabId: string | null, owner: BrowserTabOwner | null = null): string {
  const params = new URLSearchParams();
  if (tabId) params.set('tab', tabId);
  else if (owner?.kind === 'conversation') params.set('conversation', owner.name);
  else if (owner?.kind === 'issue') params.set('issue', owner.issueId);
  const search = params.toString();
  return `/m/browser${search ? `?${search}` : ''}`;
}

/** PAN-7797: `/m/browser?signIn=<group id>`, the sign-in pages of one "Needs you" entry, full screen. */
export function mobileSignInPath(groupId: string): string {
  return `/m/browser?${new URLSearchParams({ signIn: groupId }).toString()}`;
}

/** PAN-7945: `/m?tab=projects&project=<key>`, the page of one project. */
export function mobileProjectPath(projectKey: string): string {
  return `/m?${new URLSearchParams({ tab: 'projects', project: projectKey }).toString()}`;
}

/** PAN-6709: what a phone timelapse shows: a project's default branch or a workspace registry row's head. */
export type MobileTimelapseTarget = { kind: 'project'; projectKey: string } | { kind: 'workspace'; workspaceId: string };

/** PAN-6709 D2: `/m/timelapse`, the project list or one target's timelapse. */
export function mobileTimelapsePath(target: MobileTimelapseTarget | null, issueId: string | null = null): string {
  const params = new URLSearchParams();
  if (target?.kind === 'workspace') params.set('workspace', target.workspaceId);
  else if (target?.kind === 'project') params.set('project', target.projectKey);
  if (target && issueId) params.set('issue', issueId);
  const search = params.toString();
  return `/m/timelapse${search ? `?${search}` : ''}`;
}

/** The screens. `home`, `conversations`, `projects` and `tools` are the first screens of the four tabs. */
export type MobileTab = 'home' | 'needs-you' | 'to-approve' | 'conversations' | 'projects' | 'pipeline' | 'timelapse' | 'tools' | 'browser' | 'usage' | 'bots';

export interface MobileRoute {
  tab: MobileTab;
  subjectId: string | null;
  conversationId: string | null;
  issueId: string | null;
  /** PAN-7945: the project whose page shows; set only on the projects tab. */
  projectKey?: string;
  /** PAN-7881: the message to mark; set only on the To approve tab. */
  entryId?: string | null;
  /** PAN-5219: the notification event the sheet opened from, when any. */
  issueEvent?: { kind: PhoneIssueEvent; at: string | null };
  /** PAN-6051: the browser tab shown full screen; set only on the browser tab. */
  browserTabId?: string | null;
  /** PAN-6051: the owner the browser tab list is filtered to; set only on the browser tab. */
  browserOwner?: BrowserTabOwner | null;
  /** PAN-7797: the Needs-you entry whose sign-in pages show full screen; set only on the browser tab. */
  browserSignIn?: string;
  /** PAN-6709 D3: the timelapse shown full screen; set only on the timelapse tab, null for the project list. */
  timelapseTarget?: MobileTimelapseTarget | null;
  /** PAN-6709 D3: the issue sheet a timelapse was opened from; set only on the timelapse tab. */
  timelapseIssueId?: string | null;
  /** PAN-8200: what follows `/m/bots?`, as on `/bots`; set only on the bots tab, '' for the list. */
  botsQuery?: string;
}

export const PHONE_BOTS_PATH = '/m/bots';

const plainRoute = (tab: MobileTab): MobileRoute => ({ tab, subjectId: null, conversationId: null, issueId: null });

/** Screens that `?tab=` alone names. */
const PLAIN_TABS: ReadonlySet<string> = new Set<MobileTab>(['home', 'conversations', 'projects', 'tools', 'usage']);

/**
 * The screen an address names. The old addresses come first, so that Home never takes the place of
 * one; an address that names nothing here is Home, and nothing in it is read any further.
 *
 * D-4661-3: a pipeline pathname decides the tab and ignores every other query parameter; otherwise
 * the existing rules apply, with issueId always null.
 */
export function readMobileRoute(search: string, pathname = '/m'): MobileRoute {
  const params = new URLSearchParams(search);
  if (pathname === PHONE_BOTS_PATH || pathname === `${PHONE_BOTS_PATH}/`) return { ...plainRoute('bots'), botsQuery: params.toString() };
  if (pathname === '/m/timelapse' || pathname === '/m/timelapse/') {
    const workspace = params.get('workspace') || null;
    const project = params.get('project') || null;
    const timelapseTarget: MobileTimelapseTarget | null = workspace
      ? { kind: 'workspace', workspaceId: workspace }
      : project ? { kind: 'project', projectKey: project } : null;
    const issue = params.get('issue') || null;
    const timelapseIssueId = timelapseTarget && issue ? issue.toUpperCase() : null;
    return { tab: 'timelapse', subjectId: null, conversationId: null, issueId: null, timelapseTarget, timelapseIssueId };
  }
  if (pathname === '/m/pipeline' || pathname === '/m/pipeline/') {
    const issueId = params.get('issue') || null;
    const kind = parsePhoneIssueEvent(params.get('event'));
    const issueEvent = issueId && kind ? { kind, at: params.get('at') || null } : undefined;
    return { tab: 'pipeline', issueId, subjectId: null, conversationId: null, issueEvent };
  }
  if (pathname === '/m/browser' || pathname === '/m/browser/') {
    const browserSignIn = params.get('signIn');
    if (browserSignIn) return { tab: 'browser', subjectId: null, conversationId: null, issueId: null, browserSignIn };
    const browserTabId = params.get('tab') || null;
    const conversation = params.get('conversation') || null;
    const issue = params.get('issue') || null;
    const browserOwner: BrowserTabOwner | null =
      browserTabId !== null ? null : conversation ? { kind: 'conversation', name: conversation } : issue ? { kind: 'issue', issueId: issue.toUpperCase() } : null;
    return { tab: 'browser', subjectId: null, conversationId: null, issueId: null, browserTabId, browserOwner };
  }
  if (pathname !== '/m' && pathname !== '/m/') return plainRoute('home');
  const conversationId = params.get('conversation') || null;
  if (conversationId) return { tab: 'conversations', subjectId: null, conversationId, issueId: null };
  const tab = params.get('tab');
  if (tab === 'to-approve') return { tab: 'to-approve', subjectId: null, conversationId: null, issueId: null, entryId: params.get('entry') || null };
  const project = params.get('project');
  if (tab === 'projects' && project) return { ...plainRoute('projects'), projectKey: project };
  if (tab && PLAIN_TABS.has(tab)) return plainRoute(tab as MobileTab);
  if (tab && tab !== 'needs-you') return plainRoute('home');
  return { tab: 'needs-you', subjectId: params.get('subject') || null, conversationId: null, issueId: null };
}

export function routeOfPath(path: string): MobileRoute {
  const [pathname, search] = path.split('?', 2);
  return readMobileRoute(search ?? '', pathname);
}

/** The address of a screen; `readMobileRoute` reads it back. */
export function mobilePath(route: MobileRoute): string {
  if (route.tab === 'pipeline') {
    if (!route.issueId) return '/m/pipeline';
    return phoneIssueSheetPath(route.issueId, route.issueEvent?.at ? { kind: route.issueEvent.kind, at: route.issueEvent.at } : null);
  }
  if (route.tab === 'browser' && route.browserSignIn) return mobileSignInPath(route.browserSignIn);
  if (route.tab === 'browser') return mobileBrowserPath(route.browserTabId ?? null, route.browserOwner ?? null);
  if (route.tab === 'timelapse') return mobileTimelapsePath(route.timelapseTarget ?? null, route.timelapseIssueId ?? null);
  if (route.tab === 'bots') return `${PHONE_BOTS_PATH}${route.botsQuery ? `?${route.botsQuery}` : ''}`;
  const params = new URLSearchParams();
  if (route.conversationId) params.set('conversation', route.conversationId);
  else if (PLAIN_TABS.has(route.tab)) {
    params.set('tab', route.tab);
    if (route.projectKey) params.set('project', route.projectKey);
  }
  else if (route.tab === 'to-approve') {
    params.set('tab', 'to-approve');
    if (route.entryId) params.set('entry', route.entryId);
  }
  else if (route.subjectId) params.set('subject', route.subjectId);
  const search = params.toString();
  return `/m${search ? `?${search}` : ''}`;
}

/** The first screen of each tab. */
const TAB_ROOTS: Record<PhoneTab, MobileTab> = { home: 'home', chats: 'conversations', projects: 'projects', tools: 'tools' };

/** One conversation, by its id or name. */
export const mobileConversationPath = (id: string): string => mobilePath({ ...plainRoute('conversations'), conversationId: id });

export const tabRootPath = (tab: PhoneTab): string => mobilePath(plainRoute(TAB_ROOTS[tab]));

/** Home, by its own address: `/m` alone stays the "Needs you" list that sent notifications name. */
export const PHONE_HOME_PATH = tabRootPath('home');

/** The tab a screen belongs to when a link opens it with nothing before it. */
export function tabOfRoute({ tab, browserSignIn }: MobileRoute): PhoneTab {
  if (tab === 'conversations') return 'chats';
  if (tab === 'projects' || tab === 'pipeline' || tab === 'timelapse') return 'projects';
  // PAN-7797: a sign-in belongs to its "Needs you" entry, not to the browser.
  if (tab === 'tools' || tab === 'usage' || tab === 'bots' || (tab === 'browser' && !browserSignIn)) return 'tools';
  return 'home';
}

/** What an address of the browser is, for the history of the tabs. */
export function describePhonePath(path: string): PhoneAddress {
  const route = routeOfPath(path);
  const tab = tabOfRoute(route);
  return { tab, root: route.tab === TAB_ROOTS[tab] && !route.conversationId && !route.projectKey };
}

/** PAN-8200: the chat of a bot, without the tab bar, so that its messages keep their room above the keyboard. */
export function isBotChat({ tab, botsQuery = '' }: MobileRoute): boolean {
  const params = new URLSearchParams(botsQuery);
  return tab === 'bots' && params.has('bot') && params.has('chat') && !params.has('view');
}

/** From a chat to the chats of its bot, from a page of a bot to the bot, and from everything else to the list. */
function parentOfBots(params: URLSearchParams): string {
  const bot = params.get('bot');
  if (!bot || params.get('view') === 'home') return PHONE_BOTS_PATH;
  const host = params.get('host');
  const isChat = params.has('chat') && !params.has('view');
  return `${PHONE_BOTS_PATH}?${new URLSearchParams({ bot, ...(host ? { host } : {}), ...(isChat ? {} : { view: 'home' }) }).toString()}`;
}

/** Where Back leads from a screen that a link opened with nothing before it. */
export function parentPath(route: MobileRoute): string {
  if (route.conversationId) return tabRootPath('chats');
  if (route.browserSignIn) return mobilePath(plainRoute('needs-you'));
  if (route.browserTabId || route.browserOwner) return mobileBrowserPath(null);
  // PAN-6709 D14: the issue sheet that the timelapse was opened from, else the list of projects.
  if (route.timelapseTarget) return route.timelapseIssueId ? phoneIssueSheetPath(route.timelapseIssueId) : mobileTimelapsePath(null);
  if (route.botsQuery) return parentOfBots(new URLSearchParams(route.botsQuery));
  if (route.issueId || route.tab === 'timelapse') return mobilePath(plainRoute('pipeline'));
  return tabRootPath(tabOfRoute(route));
}

/** D-4661-9: these screens cover the header and the tab bar. */
export const isFullScreen = (route: MobileRoute): boolean =>
  Boolean(route.conversationId || route.issueId || route.browserTabId || route.browserSignIn || route.timelapseTarget);

/** Goes to a `/m` path; Back returns to where the phone is now. */
export const navigateMobilePath = pushPhonePath;

/**
 * PAN-8185 WI-1: what the matrix of `delivery-matrix.ts` is made of. Only data.
 *
 * - `MANAGED_BOT_ISSUES`: the child issues of the campaign, and the two fleet issues it depends on.
 * - `REFERENCE`: what the public documentation of Orca Bots said for v1.4.328, in our own words, and which capability of Overdeck answers it.
 *   Where Overdeck behaves in another way, `difference` says how, and names the page that tells our users.
 * - `MANAGED_BOT_CAPABILITIES`: one row for each capability. A `key` never changes: evidence is filed under it.
 * - `LIVE_CHECKS`: what no fixture can show. A capability stays unverified until each of its checks passed for it in `delivery-evidence.json`.
 */

/** Where a capability is promised. `linked`: the bot is on a computer that is linked to this one. */
export type CapabilityHost = 'linux' | 'macos' | 'windows' | 'linked';

export interface ManagedBotCapability {
  readonly key: string;
  readonly issue: string;
  readonly title: string;
  /** Keys of the capabilities that have to work first. */
  readonly needs: readonly string[];
  /** The harnesses behind the bot for which it is promised. Empty: no agent takes part. */
  readonly agents: readonly string[];
  readonly hosts: readonly CapabilityHost[];
  /** With the host `linked`: the door of the other computer, as it stands in `ROUTE_SCOPES`. */
  readonly linkedDoor?: string;
  /** The automatic tests that show it, as paths from the root of the repository. */
  readonly proofs: readonly string[];
  /** Keys of `LIVE_CHECKS`. */
  readonly live: readonly string[];
  /** Overdeck does not have it, on purpose. It says why, and where our users read it. */
  readonly unsupported?: Documented;
  /** The entry of a catalog of the product that this row is about, such as the service of a chat. */
  readonly product?: { readonly catalog: ProductCatalog; readonly id: string };
}

export type ProductCatalog = 'jobs' | 'specialists' | 'channels' | 'imports' | 'apps';

export interface Documented {
  readonly says: string;
  /** `<path>#<anchor of a heading>` in this repository. */
  readonly page: string;
}

export interface ReferenceBehavior {
  readonly id: string;
  /** The page of the reference, under https://orca.dev/docs. */
  readonly source: string;
  readonly says: string;
  readonly answeredBy: string;
  readonly difference?: Documented;
}

const SERVER = 'src/dashboard/server/services/managed-bots/__tests__';
const PAGE = 'src/dashboard/frontend/src/components/bots/__tests__';
/** One story through many parts (PAN-8185): each is a proof of the rows that only hold together. */
const INCIDENT = 'tests/integration/managed-bots/__tests__/delivery-incident.test.ts';
const PRIVACY = 'tests/integration/managed-bots/__tests__/delivery-privacy.test.ts';
const JOURNEY = `${PAGE}/acceptance/__tests__/delivery-journey.test.tsx`;
const JOURNEY_IN_BROWSER = 'src/dashboard/frontend/tests/pan-8185-bot-journey.spec.ts';
const DELIVERY = 'docs/managed-bots/delivery.md';
const CLAUDE = ['claude-code'];
const DESK: readonly CapabilityHost[] = ['linux', 'macos'];
const ANYWHERE: readonly CapabilityHost[] = [...DESK, 'linked'];
const TURNS = '/api/machines/work/bot-turns';
const HANDOFFS = '/api/machines/work/bot-handoffs';

export const MANAGED_BOT_ISSUES: Readonly<Record<string, string>> = {
  'PAN-8186': 'create a persistent identity on a chosen machine',
  'PAN-8187': 'separate requesting work from approving sensitive actions',
  'PAN-8188': 'keep Home and task chats separate across restarts and agent changes',
  'PAN-8189': 'give each bot editable instructions, private memory, skills and tools',
  'PAN-8190': 'track commitments, questions, waiting work and replies',
  'PAN-8191': 'send issues and pull requests to bots and supervise workers',
  'PAN-8192': 'schedule work and react to filtered events and webhooks',
  'PAN-8193': 'suggest next steps, maintain memory and enforce spending limits',
  'PAN-8194': 'route Slack, Google Chat, GitHub and Linear threads to named bots',
  'PAN-8195': 'connect Telegram and Discord chats, topics and roles',
  'PAN-8196': 'support Feishu, Lark and macOS Messages on the bot host',
  'PAN-8197': 'connect Google Workspace, MCP tools and Composio apps',
  'PAN-8198': 'share access and coordinate bots in rooms across paired machines',
  'PAN-8199': 'offer 24 starter jobs, Overdeck specialists and safe imports',
  'PAN-8200': 'organize the dashboard and run bot work from a phone',
  'PAN-8213': 'scope write credentials to one owner agent for each vendor',
  'PAN-8214': 'named workflows in several steps, routed by capability',
};

export const LIVE_CHECKS: Readonly<Record<string, string>> = {
  'claude-code': 'A running Claude Code answers in a chat of a bot and keeps to its boundary',
  'linked-computers': 'Two real computers with a link between them',
  teammate: 'A real second person with a sign-in of their own',
  forge: 'A real repository at GitHub, with its issues, pull requests and checks',
  slack: 'A real Slack workspace',
  'google-chat': 'A real Google Chat space',
  linear: 'A real Linear team',
  telegram: 'A real Telegram bot, in a direct chat and a forum',
  discord: 'A real Discord application on a server',
  feishu: 'A real company in Feishu',
  lark: 'A real company in Lark',
  messages: 'A Mac that is signed in to iMessage, after its owner agreed',
  google: 'A real Google account, connected through a client of the operator',
  composio: 'A real Composio project',
  'mcp-vendor': 'A real MCP server of a vendor',
  'other-tool': 'A bot folder that the other tool wrote itself',
  'external-client': 'A hosted client such as Grok Bot, signed in over the public address',
  iphone: 'A real iPhone with the app, after its owner agreed',
  android: 'A real Android phone with the app, after its owner agreed',
  push: 'A notification through the push services of Apple and Google, after the owner of the phone agreed',
};

/** These use the phone or the Mac of a person, so its owner agrees first. */
export const NEEDS_CONSENT: readonly string[] = ['messages', 'iphone', 'android', 'push'];

/** The name of each template in the reference, and the starter job of Overdeck that does the same work. */
export const REFERENCE_TEMPLATES: Readonly<Record<string, string>> = {
  'Bug investigation': 'bug-investigation',
  'CI failures': 'ci-failures',
  'Daily standup notes': 'daily-standup',
  'Pull request review': 'pull-request-review',
  'Release notes': 'release-notes',
  'Docs upkeep': 'docs-upkeep',
  'Deploy watch': 'deploy-watch',
  'Bug report intake': 'bug-intake',
  'GitHub issue triage': 'github-issue-triage',
  'Support triage': 'support-triage',
  'Feedback digest': 'feedback-digest',
  'Backlog cleanup': 'backlog-cleanup',
  'Dependency updates': 'dependency-updates',
  'Security check': 'security-check',
  'Release readiness': 'release-readiness',
  'Incident notes': 'incident-notes',
  'On-call handoff': 'on-call-handoff',
  'Replies you owe': 'replies-owed',
  'Email digest': 'email-digest',
  'Meeting prep': 'meeting-prep',
  'Project briefing': 'project-briefing',
  'Spec drafting': 'spec-drafting',
  'Unreviewed agent work': 'unreviewed-work',
  'Workspace cleanup': 'workspace-cleanup',
};

/** The live check of the account that a starter job cannot work without. An answer in a chat is no proof of it. */
export const JOB_ACCOUNTS: Readonly<Record<string, 'google' | 'mcp-vendor'>> = {
  'support-triage': 'google', 'replies-owed': 'google', 'email-digest': 'google', 'meeting-prep': 'google',
  'pull-request-review': 'mcp-vendor', 'unreviewed-work': 'mcp-vendor', 'ci-failures': 'mcp-vendor', 'deploy-watch': 'mcp-vendor',
  'backlog-cleanup': 'mcp-vendor', 'bug-intake': 'mcp-vendor', 'github-issue-triage': 'mcp-vendor',
};

/** What Overdeck adds: the bots that work with its own pipeline. */
export const OVERDECK_SPECIALISTS: Readonly<Record<string, string>> = {
  flywheel: 'Flywheel', 'ci-doctor': 'CI Doctor', 'release-manager': 'Release Manager', 'product-manager': 'Product Manager', 'chief-of-staff': 'Chief of Staff',
};

const CHANNELS: readonly (readonly [id: string, title: string, issue: string, proofs: readonly string[], hosts?: readonly CapabilityHost[]])[] = [
  ['slack', 'Slack', 'PAN-8194', [`${SERVER}/routes-thread.test.ts`, `${SERVER}/routes-reply.test.ts`]],
  ['google-chat', 'Google Chat', 'PAN-8194', [`${SERVER}/routes-thread.test.ts`, `${SERVER}/routes-reply.test.ts`]],
  ['github', 'GitHub', 'PAN-8194', [`${SERVER}/routes-tracker.test.ts`, `${SERVER}/routes-reply.test.ts`]],
  ['linear', 'Linear', 'PAN-8194', [`${SERVER}/routes-tracker.test.ts`, `${SERVER}/routes-reply.test.ts`]],
  ['telegram', 'Telegram', 'PAN-8195', [`${SERVER}/messengers-telegram.test.ts`, `${SERVER}/messengers-door.test.ts`, `${PAGE}/messengers-manage.test.tsx`]],
  ['discord', 'Discord', 'PAN-8195', [`${SERVER}/messengers-discord.test.ts`, `${SERVER}/messengers-door.test.ts`, `${PAGE}/messengers-manage.test.tsx`]],
  ['feishu', 'Feishu', 'PAN-8196', [`${SERVER}/localchat-lark.test.ts`, `${SERVER}/messengers-disconnect.test.ts`, `${PAGE}/localchat-health.test.tsx`]],
  ['lark', 'Lark', 'PAN-8196', [`${SERVER}/localchat-lark.test.ts`, `${SERVER}/messengers-disconnect.test.ts`, `${PAGE}/localchat-health.test.tsx`]],
  ['imessage', 'Messages', 'PAN-8196', [`${SERVER}/localchat-messages.test.ts`, `${SERVER}/messengers-disconnect.test.ts`, `${PAGE}/localchat-health.test.tsx`], ['macos']],
];
const LIVE_OF_CHANNEL: Readonly<Record<string, string>> = { github: 'forge', imessage: 'messages' };

const IMPORTS: readonly (readonly [id: string, title: string])[] = [['overdeck', 'the export of another Overdeck'], ['openclaw', 'OpenClaw'], ['hermes', 'Hermes'], ['openbot', 'OpenBot']];

export const MANAGED_BOT_CAPABILITIES: readonly ManagedBotCapability[] = [
  {
    key: 'identity.create', issue: 'PAN-8186', title: 'Create a bot with a lasting id on a chosen computer', needs: [], agents: [], hosts: ANYWHERE, linkedDoor: TURNS,
    proofs: [`${SERVER}/identity-profiles.test.ts`, `${PAGE}/identity-create.test.tsx`], live: ['linked-computers'],
  },
  {
    key: 'identity.recover', issue: 'PAN-8186', title: 'Pause, archive and restore a bot, and find it again after a restart', needs: ['identity.create'], agents: [], hosts: DESK,
    proofs: [`${SERVER}/identity-profiles.test.ts`, `${SERVER}/identity-directory.test.ts`], live: ['claude-code'],
  },
  {
    key: 'identity.external', issue: 'PAN-8186', title: 'An outside client stays a connected bot: it gets a task with a file and sends one report', needs: [], agents: [], hosts: DESK,
    proofs: ['tests/integration/mcp-relay/bot-tasks-loopback.test.ts', 'src/dashboard/server/routes/__tests__/bot-tasks.test.ts', `${SERVER}/identity-directory.test.ts`], live: ['external-client'],
  },
  {
    key: 'authority.request', issue: 'PAN-8187', title: 'Only people with a grant may ask', needs: ['identity.create'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/authority-admission.test.ts`], live: ['teammate'],
  },
  {
    key: 'authority.approve', issue: 'PAN-8187', title: 'Only the operator in person approves one exact step, once', needs: ['authority.request'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/authority-effects.test.ts`, `${PAGE}/authority-review.test.tsx`], live: ['claude-code'],
  },
  {
    key: 'authority.revoke', issue: 'PAN-8187', title: 'Access that is taken away stops the open work', needs: ['authority.request'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/authority-admission.test.ts`, `${SERVER}/authority-effects.test.ts`, INCIDENT, PRIVACY], live: ['teammate'],
  },
  {
    key: 'chats.home', issue: 'PAN-8188', title: 'A private Home and side chats with histories of their own', needs: ['identity.create'], agents: CLAUDE, hosts: ANYWHERE, linkedDoor: TURNS,
    proofs: [`${SERVER}/chats-binding.test.ts`, `${SERVER}/chats-away.test.ts`, `${PAGE}/chats-inbox.test.tsx`], live: ['claude-code', 'linked-computers'],
  },
  {
    key: 'chats.recover', issue: 'PAN-8188', title: 'A chat goes on after a restart and with another agent', needs: ['chats.home'], agents: CLAUDE, hosts: ANYWHERE, linkedDoor: TURNS,
    proofs: [`${SERVER}/chats-resume.test.ts`, `${SERVER}/chats-away.test.ts`], live: ['claude-code', 'linked-computers'],
  },
  {
    key: 'memory.shared', issue: 'PAN-8189', title: 'A fact of a project reaches every chat about it, and a private note reaches nobody else', needs: ['chats.home'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/memory-storage.test.ts`, `${PAGE}/memory-editor.test.tsx`], live: ['claude-code'],
  },
  {
    key: 'memory.abilities', issue: 'PAN-8189', title: 'Skills and connected tools, each allowed by the operator', needs: ['authority.approve'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/memory-abilities.test.ts`, 'src/lib/mcp/__tests__/remote-tools.test.ts'], live: ['claude-code', 'mcp-vendor'],
  },
  {
    key: 'items.track', issue: 'PAN-8190', title: 'Promises, questions and waiting work outlive the chat and the agent', needs: ['chats.home'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/items-commitments.test.ts`, `${SERVER}/items-resume.test.ts`, `${PAGE}/items-board.test.tsx`], live: ['claude-code', 'forge'],
  },
  {
    key: 'work.send', issue: 'PAN-8191', title: 'Send an issue or a pull request to a bot', needs: ['chats.home'], agents: CLAUDE, hosts: ANYWHERE, linkedDoor: TURNS,
    proofs: [`${SERVER}/work-dispatch.test.ts`, `${PAGE}/work-send.test.tsx`], live: ['forge', 'linked-computers'],
  },
  {
    key: 'work.isolated', issue: 'PAN-8191', title: 'Workers in worktrees of their own, whose reports come back to the bot', needs: ['work.send', 'authority.approve'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/work-supervise.test.ts`, `${SERVER}/work-launch.test.ts`, 'src/lib/workspaces/__tests__/worker-worktrees.test.ts', INCIDENT], live: ['claude-code', 'forge'],
  },
  {
    key: 'rules.time', issue: 'PAN-8192', title: 'Rules at a time, which run once and make up for the last time they missed', needs: ['chats.home'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/automation-rules.test.ts`, `${SERVER}/automation-delivery.test.ts`, `${PAGE}/automation-history.test.tsx`], live: ['claude-code'],
  },
  {
    key: 'rules.event', issue: 'PAN-8192', title: 'Rules for events of GitHub, chats and webhooks', needs: ['rules.time'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/automation-events.test.ts`, `${SERVER}/automation-delivery.test.ts`, INCIDENT], live: ['claude-code', 'forge'],
  },
  {
    key: 'upkeep.limits', issue: 'PAN-8193', title: 'A budget for each bot, which stops work when it is used up', needs: ['chats.home'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/upkeep-limits.test.ts`, `${PAGE}/upkeep-budget.test.tsx`], live: ['claude-code'],
  },
  {
    key: 'upkeep.look', issue: 'PAN-8193', title: 'The bot looks around and suggests what to do next, and changes nothing', needs: ['upkeep.limits'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/upkeep-suggest.test.ts`, `${PAGE}/upkeep-look.test.tsx`], live: ['claude-code'],
  },
  {
    key: 'upkeep.tidy', issue: 'PAN-8193', title: 'The bot tidies its memory, with an undo', needs: ['upkeep.limits', 'memory.shared'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/upkeep-tidy.test.ts`, `${PAGE}/upkeep-tidy.test.tsx`], live: ['claude-code'],
  },
  ...CHANNELS.map(([id, title, issue, proofs, hosts = DESK]): ManagedBotCapability => ({
    key: `channel.${id}`, issue, title: `Ask a named bot from ${title}, and get the answer in the same thread`, needs: ['chats.home', 'authority.request'], agents: CLAUDE, hosts, proofs,
    live: [LIVE_OF_CHANNEL[id] ?? id], product: { catalog: 'channels', id },
  })),
  {
    key: 'apps.google', issue: 'PAN-8197', title: 'Mail, calendars and files of a Google account', needs: ['memory.abilities'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/apps-google.test.ts`, `${SERVER}/apps-google-parts.test.ts`, `${PAGE}/apps-cards.test.tsx`, PRIVACY], live: ['google'], product: { catalog: 'apps', id: 'google' },
  },
  {
    key: 'apps.composio', issue: 'PAN-8197', title: 'An app through Composio', needs: ['memory.abilities'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/apps-grants.test.ts`, `${PAGE}/apps-cards.test.tsx`], live: ['composio'], product: { catalog: 'apps', id: 'composio' },
  },
  {
    key: 'apps.host', issue: 'PAN-8197', title: 'An MCP server of this computer', needs: ['memory.abilities'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/apps-grants.test.ts`, 'src/lib/mcp/__tests__/remote-tools.test.ts'], live: ['mcp-vendor'], product: { catalog: 'apps', id: 'host' },
  },
  {
    key: 'rooms.share', issue: 'PAN-8198', title: 'Share a bot with one named person, and take it back', needs: ['authority.revoke'], agents: CLAUDE, hosts: ANYWHERE, linkedDoor: HANDOFFS,
    proofs: [`${SERVER}/rooms-membership.test.ts`, PRIVACY], live: ['teammate', 'linked-computers'],
  },
  {
    key: 'rooms.handoff', issue: 'PAN-8198', title: 'One bot asks another one, also on a linked computer', needs: ['rooms.share', 'upkeep.limits'], agents: CLAUDE, hosts: ANYWHERE, linkedDoor: HANDOFFS,
    proofs: [`${SERVER}/rooms-handoff.test.ts`, PRIVACY], live: ['claude-code', 'linked-computers'],
  },
  {
    key: 'rooms.posts', issue: 'PAN-8198', title: 'People and bots in one room', needs: ['rooms.handoff'], agents: CLAUDE, hosts: ANYWHERE, linkedDoor: HANDOFFS,
    proofs: [`${SERVER}/rooms-posts.test.ts`, `${PAGE}/rooms-room.test.tsx`], live: ['teammate', 'linked-computers'],
  },
  ...Object.entries(REFERENCE_TEMPLATES).map(([, id]): ManagedBotCapability => ({
    key: `job.${id}`, issue: 'PAN-8199', title: `Starter job "${id}"`, needs: ['identity.create', 'rules.time'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/library-catalog.test.ts`, `${PAGE}/library-gallery.test.tsx`], live: ['claude-code', ...(JOB_ACCOUNTS[id] ? [JOB_ACCOUNTS[id]] : [])], product: { catalog: 'jobs', id },
  })),
  ...Object.entries(OVERDECK_SPECIALISTS).map(([id, title]): ManagedBotCapability => ({
    key: `specialist.${id}`, issue: 'PAN-8199', title: `Specialist "${title}"`, needs: ['identity.create', 'items.track'], agents: CLAUDE, hosts: DESK,
    proofs: [`${SERVER}/library-specialists.test.ts`, `${PAGE}/library-gallery.test.tsx`], live: ['claude-code', 'forge'], product: { catalog: 'specialists', id },
  })),
  ...IMPORTS.map(([id, title]): ManagedBotCapability => ({
    key: `import.${id}`, issue: 'PAN-8199', title: `Take over a bot from ${title}`, needs: ['identity.create', 'memory.shared'], agents: [], hosts: DESK,
    proofs: [`${SERVER}/library-import.test.ts`, `${PAGE}/library-gallery.test.tsx`], live: ['other-tool'], product: { catalog: 'imports', id },
  })),
  {
    key: 'surfaces.desk', issue: 'PAN-8200', title: 'Folders, search and one page for each bot', needs: ['identity.create'], agents: [], hosts: DESK,
    proofs: [`${SERVER}/surfaces-layout.test.ts`, `${SERVER}/surfaces-habits.test.ts`, `${PAGE}/surfaces-navigation.test.tsx`, `${PAGE}/surfaces-detail.test.tsx`, JOURNEY_IN_BROWSER], live: ['claude-code'],
  },
  {
    key: 'surfaces.phone', issue: 'PAN-8200', title: 'Work with a bot and decide its steps on a phone', needs: ['surfaces.desk', 'authority.approve'], agents: [], hosts: DESK,
    proofs: [`${PAGE}/surfaces-phone.test.tsx`, 'src/dashboard/frontend/src/components/mobile/__tests__/PhoneHome.test.tsx', JOURNEY, JOURNEY_IN_BROWSER], live: ['iphone', 'android'],
  },
  {
    key: 'surfaces.notify', issue: 'PAN-8200', title: 'A notification opens exactly the step that waits, and names nothing private', needs: ['surfaces.phone'], agents: [], hosts: DESK,
    proofs: [`${SERVER}/items-resume.test.ts`, `${PAGE}/surfaces-phone.test.tsx`, JOURNEY, JOURNEY_IN_BROWSER], live: ['push'],
  },
  {
    key: 'fleet.owner', issue: 'PAN-8213', title: 'One writer for each vendor also holds for the tools of a bot', needs: ['memory.abilities'], agents: CLAUDE, hosts: DESK,
    proofs: ['src/lib/fleet/__tests__/owner-assign.test.ts', `${SERVER}/apps-grants.test.ts`], live: ['mcp-vendor'],
  },
  {
    key: 'fleet.playbook', issue: 'PAN-8214', title: 'A starter job with several steps has a playbook that the runner takes', needs: ['work.isolated'], agents: [], hosts: DESK,
    proofs: [`${SERVER}/library-catalog.test.ts`], live: ['claude-code'],
  },
  {
    key: 'bots.switch-off', issue: 'PAN-8186', title: 'One switch that turns all bots off', needs: [], agents: [], hosts: [], proofs: [], live: [],
    unsupported: { says: 'There is no switch for all bots. Each bot is paused or archived by itself.', page: `${DELIVERY}#known-differences` },
  },
  {
    key: 'chats.commands', issue: 'PAN-8188', title: 'Commands in a chat that empty or shorten its session', needs: [], agents: [], hosts: [], proofs: [], live: [],
    unsupported: { says: 'A chat has no commands such as `!new`. A new side chat starts with an empty session.', page: `${DELIVERY}#known-differences` },
  },
];

const only = (says: string, page: string): Documented => ({ says, page });
const ONLY_CLAUDE = only('Only Claude Code can work behind a bot, because Overdeck can hold no other agent to the boundary of a bot.', 'configuration/bots.mdx#managed-bots');
const ONLY_OPERATOR = only('Whoever asked cannot approve. Only the operator can.', 'configuration/bots.mdx#who-may-ask-it-and-who-approves');
const OWN_BOT = only('The bot of Discord is one of the operator, and no cloud of Overdeck takes part.', 'configuration/bots.mdx#let-people-ask-it-from-telegram-or-discord');

/** Read on 2027-01-01. The pages name no version themselves; the release notes of v1.4.328 were read beside them. */
export const REFERENCE: { readonly version: string; readonly readOn: string; readonly behaviors: readonly ReferenceBehavior[] } = {
  version: '1.4.328',
  readOn: '2027-01-01',
  behaviors: [
    { id: 'create', source: 'bots', says: 'A bot has a name, a picture, a computer, an agent, a model and an effort.', answeredBy: 'identity.create' },
    { id: 'agents', source: 'agents/supported', says: 'Bots run with many coding agents, also with custom ones.', answeredBy: 'chats.home', difference: ONLY_CLAUDE },
    {
      id: 'desktop-systems', source: 'bots/security', says: 'Bots live on a computer with macOS, Windows or Linux.', answeredBy: 'identity.create',
      difference: only('Bots on Windows are not promised, because the sandbox for agents is missing there.', 'docs/WINDOWS.md#what-is-missing'),
    },
    { id: 'switch-off', source: 'bots', says: 'One setting turns all bots off and keeps their data.', answeredBy: 'bots.switch-off' },
    { id: 'folders', source: 'bots', says: 'Folders and pins order the bots, and a deleted folder keeps its bots.', answeredBy: 'surfaces.desk' },
    { id: 'home-and-chats', source: 'bots', says: 'A Home and separate chats share memory, character and skills.', answeredBy: 'chats.home' },
    { id: 'agent-switch', source: 'bots', says: 'Another agent can be chosen for the Home.', answeredBy: 'chats.recover' },
    { id: 'restart', source: 'bots', says: 'Chats of bots on this computer go on after a restart of the app.', answeredBy: 'chats.recover' },
    {
      id: 'follow-ups', source: 'bots', says: 'A message to a busy bot joins its turn, or waits when that is chosen.', answeredBy: 'chats.recover',
      difference: only('A message waits by default. "Send now" gives it to the running turn.', 'features/conversations.mdx#while-the-bot-works'),
    },
    { id: 'chat-commands', source: 'bots', says: 'Commands in a chat start afresh or shorten a long one.', answeredBy: 'chats.commands' },
    { id: 'tracking', source: 'bots', says: 'Open tasks and questions are tracked and shown as needing you, in progress, waiting and closed.', answeredBy: 'items.track' },
    { id: 'send-tasks', source: 'bots', says: 'Issues and pull requests of GitHub, GitLab, Linear and Jira are sent to a bot.', answeredBy: 'work.send' },
    { id: 'workers', source: 'bots', says: 'Code work goes to workers in worktrees of their own, and their pull requests come back to the bot.', answeredBy: 'work.isolated' },
    {
      id: 'schedules', source: 'cli/automations', says: 'Automations run hourly, daily, on weekdays, weekly, by cron or by RRULE, and can be checked by a command first.', answeredBy: 'rules.time',
      difference: only('There is no RRULE and no command as a check. A rule can look at open items or at one issue or pull request first.', 'configuration/triggers.mdx#what-can-start-a-rule'),
    },
    { id: 'schedules-off', source: 'bots', says: 'The schedule of a template starts switched off.', answeredBy: 'job.daily-standup' },
    { id: 'github-events', source: 'bots/connectors', says: 'Events of GitHub start an automation.', answeredBy: 'rules.event' },
    { id: 'webhooks', source: 'bots/connectors', says: 'Any tool can start an automation through an address of its own, with or without a signature.', answeredBy: 'rules.event' },
    {
      id: 'look-around', source: 'bots', says: 'The bot looks around every four hours on weekdays, without changing anything.', answeredBy: 'upkeep.look',
      difference: only('It is off until the operator has seen its times and its cost and switches it on.', 'features/conversations.mdx#let-the-bot-look-around'),
    },
    {
      id: 'memory-upkeep', source: 'bots', says: 'The memory is tidied each night, with an undo.', answeredBy: 'upkeep.tidy',
      difference: only('It is off until the operator sets it up, and it proposes changes before it makes them.', 'configuration/memory.mdx#let-the-bot-tidy-its-memory'),
    },
    { id: 'memory-files', source: 'bots/security', says: 'Instructions, memory and skills can be read and edited.', answeredBy: 'memory.shared' },
    { id: 'who-can-ask', source: 'bots/security', says: 'Only the owner can ask until they add somebody.', answeredBy: 'authority.request' },
    { id: 'who-approves', source: 'bots/security', says: 'Whoever asked can approve.', answeredBy: 'authority.approve', difference: ONLY_OPERATOR },
    { id: 'take-back', source: 'bots/security', says: 'Access of people and accounts can be taken back.', answeredBy: 'authority.revoke' },
    {
      id: 'slack', source: 'bots/connectors', says: 'Each bot has a Slack app of its own, and questions can be answered on cards there.', answeredBy: 'channel.slack',
      difference: only('One Slack app serves all bots, and no question or step is settled in Slack.', 'configuration/slack.mdx#ask-a-named-bot'),
    },
    { id: 'github', source: 'bots/connectors', says: 'A mention on an issue or a pull request asks the bot.', answeredBy: 'channel.github' },
    { id: 'linear', source: 'bots/connectors', says: 'A mention or a label on an issue asks the bot.', answeredBy: 'channel.linear' },
    { id: 'telegram', source: 'bots/connectors', says: 'A bot of the owner answers in direct chats, groups and topics.', answeredBy: 'channel.telegram' },
    { id: 'discord', source: 'bots/connectors', says: 'A shared Discord app passes mentions to the bot.', answeredBy: 'channel.discord', difference: OWN_BOT },
    { id: 'feishu', source: 'bots/connectors', says: 'An app of the company answers in Feishu.', answeredBy: 'channel.feishu' },
    { id: 'lark', source: 'bots/connectors', says: 'An app of the company answers in Lark.', answeredBy: 'channel.lark' },
    { id: 'imessage', source: 'bots/connectors', says: 'On a Mac the bot answers in iMessage.', answeredBy: 'channel.imessage' },
    { id: 'google', source: 'bots/connectors', says: 'New mail and coming events start automations, through a client of the user.', answeredBy: 'apps.google' },
    { id: 'composio', source: 'bots/connectors', says: 'Other apps are connected through Composio with a key of the user.', answeredBy: 'apps.composio' },
    { id: 'mcp', source: 'bots/connectors', says: 'MCP servers are connected for one bot.', answeredBy: 'apps.host' },
    { id: 'groups', source: 'bots', says: 'Bots of this and of paired computers work in one group.', answeredBy: 'rooms.posts' },
    { id: 'ask-remote-bot', source: 'bots', says: 'A bot on a paired computer can be asked, and its answer appears under the post.', answeredBy: 'rooms.handoff' },
    {
      id: 'share', source: 'mobile', says: 'A bot is shared by a link.', answeredBy: 'rooms.share',
      difference: only('There is no link that works for anybody. Each invitation is a code for one person.', 'configuration/shared-sessions.mdx#share-a-bot-with-named-people'),
    },
    {
      id: 'import', source: 'bots/import', says: 'A bot of another app is taken over without its keys, with its automations paused, and again later.', answeredBy: 'import.openclaw',
      difference: only('Overdeck reads OpenClaw, Hermes, OpenBot and its own export, and no folder that another tool wrote on request.', 'configuration/bots.mdx#take-over-a-bot-from-another-tool'),
    },
    {
      id: 'phone', source: 'mobile', says: 'On the phone a bot can be made, changed, asked and answered.', answeredBy: 'surfaces.phone',
      difference: only('A bot is made and changed only on the computer.', 'configuration/phone.mdx#your-bots-on-the-phone'),
    },
    {
      id: 'cli', source: 'cli/reference', says: 'The command line lists bots and their chats, and changes the model of a bot.', answeredBy: 'identity.recover',
      difference: only('`pan bot` lists and changes bots and rules. Chats are on the page only.', `${DELIVERY}#known-differences`),
    },
    {
      id: 'awake', source: 'bots', says: 'A setting keeps the computer awake for schedules.', answeredBy: 'rules.time',
      difference: only('Overdeck does not keep the computer awake. It makes up for the last time a rule missed, for a day.', `${DELIVERY}#known-differences`),
    },
    ...Object.entries(REFERENCE_TEMPLATES).map(([title, id]): ReferenceBehavior => ({ id: `template.${id}`, source: 'bots/use-cases', says: `The template "${title}".`, answeredBy: `job.${id}` })),
  ],
};

/**
 * The route-scope table (PAN-2351 D-6): the one list of which scope a registry
 * credential (a paired device or an access token) needs per `METHOD path`.
 * Anything unlisted needs `admin`, so every mismatch fails closed.
 *
 * Read by the remote request gate (all HTTP under `/api/` and `/events/`), by
 * the per-route helpers in `routes/dashboard-auth.ts`, and by the WebSocket
 * upgrade gate (`WS_TERMINAL_SCOPE`; every other `/ws/*` path needs `admin`, except the
 * phone's: `/ws/browser` also admits a paired phone and `/ws/browser-device-tunnel` admits phones
 * only, PAN-6051).
 * Root credentials (internal token, root session) are `admin` and always pass.
 *
 * A `:param` segment matches exactly one non-empty path segment. Matching is
 * exact and case-sensitive on the path `gatePathname` returns. The table starts
 * minimal (D-13) and grows in the issue that adds each consumer.
 *
 * This module imports only the registry so `remote-request-gate.ts` and
 * `dashboard-auth.ts` can both import it without an import cycle.
 */
import { PanRpcGroup } from '@overdeck/contracts';

import { scopeSatisfies, type AccessTokenScope } from '../../lib/access-tokens.js';

export interface RouteScope {
  method: string;
  path: string;
  scope: AccessTokenScope;
}

export const ROUTE_SCOPES: ReadonlyArray<RouteScope> = [
  { method: 'GET', path: '/events/stream', scope: 'read:events' },
  { method: 'GET', path: '/events/version', scope: 'read:events' },
  { method: 'GET', path: '/api/issues', scope: 'read:state' },
  // PAN-5171: explicit so the `/api/issues/:id` row below never widens it (first match wins).
  { method: 'GET', path: '/api/issues/resource-allocated', scope: 'admin' },
  // PAN-7396: open, closed or unknown for up to 200 issues, for the Deacon's reaper.
  { method: 'GET', path: '/api/issues/states', scope: 'read:state' },
  // PAN-5171: one issue for the drawer, cockpit and phone sheet headers.
  { method: 'GET', path: '/api/issues/:id', scope: 'read:state' },
  // PAN-5219: the phone issue sheet's cost and checks sections.
  { method: 'GET', path: '/api/issues/:id/check-runs', scope: 'read:state' },
  { method: 'GET', path: '/api/issues/:id/costs', scope: 'read:costs' },
  // PAN-7324: the same rows as `/api/conversations`, for the conversations that worked on one issue.
  { method: 'GET', path: '/api/issues/:id/conversations', scope: 'read:conversations' },
  // PAN-6709 D5: the issue's workspace registry row, for the phone's timelapse link.
  { method: 'GET', path: '/api/issues/:id/workspace', scope: 'read:state' },
  // PAN-6944: the issue's registered member projects (public data), and the attach door; the route refuses agent tokens on POST.
  { method: 'GET', path: '/api/issues/:id/members', scope: 'read:state' },
  { method: 'POST', path: '/api/issues/:id/members', scope: 'operate' },
  // PAN-7807: the home projects of tickets of a shared prefix; the route refuses isolated agent tokens.
  { method: 'GET', path: '/api/issue-homes', scope: 'read:state' },
  { method: 'POST', path: '/api/issue-homes', scope: 'operate' },
  // PAN-6984: a ticket key's PRs and branches across registered projects (read-only forge search).
  { method: 'GET', path: '/api/tickets/:key/work', scope: 'read:state' },
  // PAN-7138: the epics the operator keeps; the route refuses isolated agent tokens.
  { method: 'GET', path: '/api/epics', scope: 'read:state' },
  // PAN-7137: an epic's tickets with their state and pull requests; the route refuses isolated agent tokens.
  { method: 'GET', path: '/api/epics/:key', scope: 'read:state' },
  // PAN-7138: what the operator stores for an epic; the routes refuse isolated agent tokens.
  { method: 'POST', path: '/api/epics/:key/items', scope: 'operate' },
  { method: 'POST', path: '/api/epics/:key/items/:id/deployed', scope: 'operate' },
  { method: 'DELETE', path: '/api/epics/:key/items/:id', scope: 'operate' },
  { method: 'POST', path: '/api/epics/:key/answers', scope: 'operate' },
  // PAN-6515 D-7: the Work UI's acceptance results (structured, already-redacted receipts).
  { method: 'GET', path: '/api/projects/:projectKey/acceptance', scope: 'read:state' },
  // PAN-6515 D-7: a replay writes a newer receipt, so a work or review agent, whose token has no `approve`, cannot replay its own result. The agent of a conversation can.
  { method: 'POST', path: '/api/projects/:projectKey/acceptance/:issueId/:evaluationId/replay', scope: 'approve' },
  // PAN-6515 D-7: raw evaluator output reads like a transcript.
  { method: 'GET', path: '/api/projects/:projectKey/acceptance/:issueId/:evaluationId/evidence', scope: 'read:conversations' },
  // PAN-7865 D-9: the preview shows message and answer text; the send is a message to an agent, and the library limits who may send it.
  { method: 'GET', path: '/api/projects/:projectKey/acceptance/:issueId/:evaluationId/follow-up', scope: 'read:conversations' },
  { method: 'POST', path: '/api/projects/:projectKey/acceptance/:issueId/:evaluationId/follow-up', scope: 'tell' },
  // PAN-6519 D-12: delivery metrics carry cost totals.
  { method: 'GET', path: '/api/projects/:projectKey/delivery-metrics', scope: 'read:costs' },
  // PAN-6519 D-12: these are a person's review minutes, so this needs `approve`. Of the agents, only the one of a conversation holds it.
  { method: 'POST', path: '/api/projects/:projectKey/delivery-metrics/review-activity', scope: 'approve' },
  // PAN-6887: which tracker new issues of a project go to (names and a link only).
  { method: 'GET', path: '/api/projects/:projectKey/issue-tracker', scope: 'read:state' },
  // PAN-6887: only a person moves a project to GitHub Issues; it writes projects.yaml.
  { method: 'POST', path: '/api/projects/:projectKey/issue-tracker', scope: 'approve' },
  // PAN-6887: creating a tracker issue from the dashboard needs `approve`. Of the agents, only the one of a conversation holds it.
  { method: 'POST', path: '/api/projects/:projectKey/issues', scope: 'approve' },
  // PAN-6669 D7: timelapse data carries daily spend.
  { method: 'GET', path: '/api/projects/:projectKey/timelapse', scope: 'read:costs' },
  { method: 'GET', path: '/api/workspace-registry/:id/timelapse', scope: 'read:costs' },
  { method: 'GET', path: '/api/projects/:projectKey/timelapse/export.html', scope: 'read:costs' },
  { method: 'GET', path: '/api/workspace-registry/:id/timelapse/export.html', scope: 'read:costs' },
  // PAN-6711: architecture maps and their impact overlay.
  { method: 'GET', path: '/api/projects/:projectKey/maps', scope: 'read:state' },
  { method: 'GET', path: '/api/projects/:projectKey/maps/:mapName', scope: 'read:state' },
  { method: 'GET', path: '/api/projects/:projectKey/map-impact', scope: 'read:state' },
  // PAN-6522 D-18: which projects have customer feedback on (keys and names only, from projects.yaml).
  { method: 'GET', path: '/api/projects/feedback-enabled', scope: 'read:state' },
  // PAN-6522 D-18: excerpts are private customer text and every pipeline agent token holds read:conversations, so reads need approve.
  { method: 'GET', path: '/api/projects/:projectKey/feedback', scope: 'approve' },
  { method: 'GET', path: '/api/projects/:projectKey/feedback/sources/:sourceId/preview', scope: 'approve' },
  // PAN-6522 D-18: the agent of a conversation holds approve as well, so these routes also ask for a person's credential.
  { method: 'POST', path: '/api/projects/:projectKey/feedback/import', scope: 'approve' },
  { method: 'POST', path: '/api/projects/:projectKey/feedback/manual', scope: 'approve' },
  { method: 'POST', path: '/api/projects/:projectKey/feedback/sources/:sourceId/purge', scope: 'approve' },
  { method: 'POST', path: '/api/projects/:projectKey/feedback/proposals/:proposalId/split', scope: 'approve' },
  { method: 'POST', path: '/api/projects/:projectKey/feedback/proposals/:proposalId/dismiss', scope: 'approve' },
  { method: 'POST', path: '/api/projects/:projectKey/feedback/proposals/:proposalId/approve', scope: 'approve' },
  { method: 'GET', path: '/api/agents', scope: 'read:state' },
  { method: 'GET', path: '/api/agent-directory', scope: 'read:state' },
  // PAN-8207: the service shows each caller only the targets they may see. Editing and the history need admin, so they have no row. Neither has /api/agent-directory/serving (PAN-8206).
  { method: 'GET', path: '/api/agent-directory/targets', scope: 'read:state' },
  // PAN-8208: the same targets, and which one gets the work. Allowing an exception (/api/agent-directory/log/:id/allow) needs admin, so it has no row.
  { method: 'GET', path: '/api/agent-directory/match', scope: 'read:state' },
  // PAN-8209: the policy behind it, without the names that the caller may not see.
  { method: 'GET', path: '/api/agent-directory/policy', scope: 'read:state' },
  // PAN-8211: the delegation log names people, tasks and costs. The route then decides whose delegations a credential reaches.
  { method: 'GET', path: '/api/agent-directory/log', scope: 'read:costs' },
  { method: 'GET', path: '/api/agent-directory/log/summary', scope: 'read:costs' },
  { method: 'GET', path: '/api/agent-directory/log/export.jsonl', scope: 'read:costs' },
  { method: 'GET', path: '/api/agent-directory/log/:id', scope: 'read:costs' },
  { method: 'POST', path: '/api/agent-directory/log/:id/cancel', scope: 'operate' },
  // PAN-8214: the service limits an agent to its own issue and its own runs. To decide about a step (/api/playbooks/runs/:id/decide) needs admin, so it has no row.
  { method: 'GET', path: '/api/playbooks', scope: 'read:state' },
  { method: 'POST', path: '/api/playbooks/preview', scope: 'read:state' },
  { method: 'GET', path: '/api/playbooks/runs', scope: 'read:state' },
  { method: 'POST', path: '/api/playbooks/runs', scope: 'operate' },
  { method: 'GET', path: '/api/playbooks/runs/:id', scope: 'read:state' },
  { method: 'GET', path: '/api/playbooks/runs/:id/wait', scope: 'read:state' },
  { method: 'POST', path: '/api/playbooks/runs/:id/retry', scope: 'operate' },
  { method: 'POST', path: '/api/playbooks/runs/:id/cancel', scope: 'operate' },
  { method: 'GET', path: '/api/flywheel/status', scope: 'read:state' },
  { method: 'GET', path: '/api/pipeline/membership', scope: 'read:state' },
  // PAN-5093: the phone's Needs-you shows the disk alert.
  { method: 'GET', path: '/api/disk-alert', scope: 'read:state' },
  // PAN-5108: the phone's Needs-you shows harness update failures.
  { method: 'GET', path: '/api/harness-auto-update', scope: 'read:state' },
  // PAN-7324: the phone's Needs-you shows a plan home that drifts. Only a person repairs it; the route refuses every other credential.
  { method: 'GET', path: '/api/plan-homes/drift', scope: 'read:state' },
  { method: 'POST', path: '/api/plan-homes/:project/repair', scope: 'approve' },
  // PAN-5045: the phone groups its conversation list by project with the desktop's resolver.
  { method: 'GET', path: '/api/registered-projects', scope: 'read:state' },
  // PAN-7680: how old what is known about each project is.
  { method: 'GET', path: '/api/registered-projects/freshness', scope: 'read:state' },
  // Only a person checks a project now; the route refuses every other credential.
  { method: 'POST', path: '/api/registered-projects/refresh', scope: 'approve' },
  // PAN-7679: the operator's stars and last use. Only a person writes them; the route refuses every other credential.
  { method: 'GET', path: '/api/registered-projects/personal', scope: 'read:state' },
  { method: 'POST', path: '/api/registered-projects/personal/star', scope: 'approve' },
  { method: 'POST', path: '/api/registered-projects/personal/open', scope: 'approve' },
  // PAN-7684: several projects at once, and the saved filters. A person only, as above.
  { method: 'POST', path: '/api/registered-projects/personal/change', scope: 'approve' },
  { method: 'POST', path: '/api/registered-projects/personal/filters', scope: 'approve' },
  // PAN-7686: the organizations and repositories the gh account may see. The routes answer only a person.
  { method: 'GET', path: '/api/github/organizations', scope: 'read:state' },
  { method: 'GET', path: '/api/github/organizations/repositories', scope: 'read:state' },
  { method: 'POST', path: '/api/github/organizations/star', scope: 'approve' },
  // PAN-7685: a person's last look at a project page. Only a person writes it; the route refuses every other credential.
  { method: 'GET', path: '/api/registered-projects/news', scope: 'read:state' },
  { method: 'POST', path: '/api/registered-projects/news/seen', scope: 'approve' },
  { method: 'GET', path: '/api/github/identities', scope: 'read:state' },
  // PAN-6896: the phone's Needs-you shows what the GitHub App lacks. POST /api/github/app/connect and
  // POST /api/github/app/check have no row (root credentials only).
  { method: 'GET', path: '/api/github/app', scope: 'read:state' },
  // PAN-5100: the phone reads the machine's telemetry setting.
  { method: 'GET', path: '/api/telemetry/client-config', scope: 'read:state' },
  { method: 'GET', path: '/api/conversations', scope: 'read:conversations' },
  // PAN-5747: explicit rows ahead of the `:id` and `:turnId` patterns, so a change to those
  // patterns cannot move these routes. A phone or a linked machine's operator reads all four
  // (PAN-4650 FR-3 covers the diffs), and neither credential ever holds admin.
  { method: 'GET', path: '/api/conversations/archived', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/auto-settle-on-merge', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/diffs/full', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/diffs/vs-main', scope: 'read:conversations' },
  // PAN-4835: the Needs-you feed, explicit so it never depends on the `:id` pattern below.
  { method: 'GET', path: '/api/conversations/pending-input', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:id', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/messages', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/about', scope: 'read:conversations' },
  { method: 'POST', path: '/api/agents/:id/message', scope: 'tell' },
  { method: 'POST', path: '/api/agents/:id/tell', scope: 'tell' },
  { method: 'POST', path: '/api/conversations/:name/message', scope: 'tell' },
  // PAN-5237: whoever can send a composer message can cancel it.
  { method: 'POST', path: '/api/conversations/:name/message/cancel', scope: 'tell' },
  // PAN-5852 Edit from here: reading the options is a read; the rewind stops and restarts the runtime.
  { method: 'GET', path: '/api/conversations/:name/rewind/options', scope: 'read:conversations' },
  { method: 'POST', path: '/api/conversations/:name/rewind', scope: 'operate' },
  // PAN-5353: Send now
  { method: 'POST', path: '/api/conversations/:name/send-now', scope: 'tell' },
  { method: 'POST', path: '/api/agents/:id/send-now', scope: 'tell' },
  { method: 'GET', path: '/api/conversations/:name/kickoff', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/archived-children', scope: 'read:conversations' }, // PAN-7110
  // PAN-7135: only a person reads. A pipeline agent's read must not clear the operator's mark.
  { method: 'POST', path: '/api/conversations/:name/read-state', scope: 'approve' },
  { method: 'POST', path: '/api/conversations/:name/kickoff', scope: 'tell' },
  // PAN-6985: link a conversation to a ticket; the handler refuses every isolated agent token.
  { method: 'PATCH', path: '/api/conversations/:name/issue', scope: 'operate' },
  { method: 'GET', path: '/api/conversations/:name/bookmarks', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/outline', scope: 'read:conversations' }, // PAN-7161
  { method: 'GET', path: '/api/conversations/:name/questions', scope: 'read:conversations' }, // PAN-7670
  { method: 'GET', path: '/api/conversations/:name/scheduled-messages', scope: 'read:conversations' },
  { method: 'POST', path: '/api/conversations/:name/scheduled-messages', scope: 'tell' },
  { method: 'PATCH', path: '/api/conversations/:name/scheduled-messages/:id', scope: 'tell' },
  { method: 'DELETE', path: '/api/conversations/:name/scheduled-messages/:id', scope: 'tell' },
  // PAN-4927 W-SCHED1: recurring schedules (PAN-4640), for the MCP schedule tools.
  { method: 'GET', path: '/api/conversations/:name/schedules', scope: 'read:conversations' },
  { method: 'POST', path: '/api/conversations/:name/schedules', scope: 'tell' },
  { method: 'PATCH', path: '/api/conversations/:name/schedules/:id', scope: 'tell' },
  { method: 'DELETE', path: '/api/conversations/:name/schedules/:id', scope: 'tell' },
  // PAN-4649: approvals need approve.
  { method: 'POST', path: '/api/conversations/:id/permission', scope: 'approve' },
  { method: 'POST', path: '/api/conversations/:id/pane-choice', scope: 'approve' },
  { method: 'POST', path: '/api/conversations/:id/pi-ask-answer', scope: 'approve' },
  { method: 'POST', path: '/api/conversations/:id/codex-approval', scope: 'approve' },
  { method: 'POST', path: '/api/conversations/:name/plan-action', scope: 'approve' },
  { method: 'POST', path: '/api/agents/:id/answer-question', scope: 'approve' },
  { method: 'POST', path: '/api/agents/:id/plan-action', scope: 'approve' },
  { method: 'POST', path: '/api/agents/:id/permissions/:requestId/respond', scope: 'approve' },
  // PAN-4649: MCP tools.
  { method: 'GET', path: '/api/palette/search', scope: 'read:conversations' },
  { method: 'POST', path: '/api/conversations', scope: 'operate' },
  { method: 'POST', path: '/api/workers', scope: 'operate' },
  // PAN-4645 WI-5: the operate surfaces a linked machine (and any token with
  // operate) may drive; the approval routes take `approve` (PAN-4649, above).
  { method: 'POST', path: '/api/conversations/:name/stop', scope: 'operate' },
  { method: 'POST', path: '/api/conversations/:name/abort', scope: 'operate' },
  // PAN-5853: archive stops the runtime like stop; unarchive restores the row.
  { method: 'POST', path: '/api/conversations/:name/archive', scope: 'operate' },
  { method: 'POST', path: '/api/conversations/:name/unarchive', scope: 'operate' },
  { method: 'POST', path: '/api/lanes', scope: 'operate' },
  // PAN-4638 WI-8: stop a lane here, or on its owner through the link.
  { method: 'POST', path: '/api/lanes/:name/stop', scope: 'operate' },
  // PAN-4938 D-11: lane_status reads one lane; lanes are state.
  { method: 'GET', path: '/api/lanes', scope: 'read:state' },
  { method: 'GET', path: '/api/lanes/:name', scope: 'read:state' },
  // PAN-4645 WI-13: a linked machine revokes its own token (the route then
  // requires exactly a machine credential).
  { method: 'DELETE', path: '/api/machines/self', scope: 'read:state' },
  // PAN-4645 WI-18: the heartbeat stream a linked machine holds open.
  { method: 'GET', path: '/api/machines/heartbeat', scope: 'read:state' },
  // PAN-4650 WI-2: the shared conversation list a linked machine caches.
  { method: 'GET', path: '/api/machines/conversations', scope: 'read:conversations' },
  // PAN-4651 WI-3: the project list (key, name, git origin) a linked machine caches.
  { method: 'GET', path: '/api/machines/projects', scope: 'read:state' },
  // PAN-4651 WI-4: work doors — a linked machine starts work here (machine credential only, checked by the routes).
  { method: 'POST', path: '/api/machines/work/conversations', scope: 'operate' },
  // PAN-8188: a bot of a linked computer that lives here (`services/managed-bots/chats-host.ts`).
  { method: 'POST', path: '/api/machines/work/bot-turns', scope: 'operate' },
  { method: 'GET', path: '/api/machines/work/bot-turns/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/machines/work/bot-turns/stop', scope: 'operate' },
  { method: 'POST', path: '/api/machines/work/bot-turns/delete', scope: 'operate' },
  { method: 'POST', path: '/api/machines/work/bot-handoffs/check', scope: 'operate' },
  { method: 'POST', path: '/api/machines/work/bot-handoffs', scope: 'operate' },
  { method: 'GET', path: '/api/machines/work/bot-handoffs/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/machines/work/bot-handoffs/:id/cancel', scope: 'operate' },
  { method: 'POST', path: '/api/machines/work/bot-handoffs/:id/delete', scope: 'operate' },
  { method: 'POST', path: '/api/machines/work/workers', scope: 'operate' },
  { method: 'POST', path: '/api/machines/work/issues/:id/start', scope: 'operate' },
  // PAN-4651 WI-8: Auto placement (read-only; fleet routes refuse channel callers).
  { method: 'POST', path: '/api/fleet/placement', scope: 'read:state' },
  // PAN-4651 WI-10: fleet spawns (operate, so an MCP token can start work on any machine).
  { method: 'POST', path: '/api/fleet/conversations', scope: 'operate' },
  { method: 'POST', path: '/api/fleet/workers', scope: 'operate' },
  { method: 'POST', path: '/api/fleet/workers/:id/stop', scope: 'operate' },
  { method: 'POST', path: '/api/fleet/issues/:id/start', scope: 'operate' },
  // PAN-4651 WI-29: the MCP list_machines tool (no routes, fingerprints or access levels).
  { method: 'GET', path: '/api/fleet/machines', scope: 'read:state' },
  // PAN-4651 WI-17: a linked machine's operator reads a project's source facts and ignored files (operator-level link only, checked by the routes).
  { method: 'GET', path: '/api/machines/projects/:key/source', scope: 'read:state' },
  { method: 'GET', path: '/api/machines/projects/:key/file', scope: 'read:state' },
  // PAN-4651 WI-19: Add this project there (operator actor on an operator-level link only, checked by the route).
  { method: 'POST', path: '/api/machines/work/projects', scope: 'operate' },
  { method: 'GET', path: '/api/machines/work/projects/:jobId', scope: 'read:state' },
  // PAN-4638 WI-3: lane work doors — home runs a gauntlet lane here (machine credential only, checked by the routes).
  { method: 'POST', path: '/api/machines/work/lanes', scope: 'operate' },
  { method: 'GET', path: '/api/machines/work/lanes/:name/status', scope: 'read:state' },
  { method: 'POST', path: '/api/machines/work/lanes/:name/reap', scope: 'operate' },
  // PAN-4651 WI-20: fleet Needs-You (owner feed for linked machines; the viewer's combined list).
  { method: 'GET', path: '/api/machines/needs-you', scope: 'read:conversations' },
  { method: 'GET', path: '/api/fleet/needs-you', scope: 'read:conversations' },
  // PAN-4944 (PAN-4927 W-APPR1): this machine's Needs-You for list_pending_input.
  { method: 'GET', path: '/api/needs-you', scope: 'read:conversations' },
  // PAN-7177: the feeds behind Needs you in one read; the route leaves out what the caller may not read.
  { method: 'GET', path: '/api/needs-you/feeds', scope: 'read:conversations' },
  // PAN-7177: the small status answers in one read; each follows its own route's row here.
  { method: 'GET', path: '/api/page-status', scope: 'read:state' },
  // PAN-5111: the last 50 pushes sent, for Settings and paired phones.
  { method: 'GET', path: '/api/push/history', scope: 'read:conversations' },
  // PAN-4651 WI-21: palette search across linked machines.
  { method: 'GET', path: '/api/fleet/search', scope: 'read:conversations' },
  // PAN-4651 WI-22: which machine is working on an issue.
  { method: 'GET', path: '/api/machines/issue-activity', scope: 'read:state' },
  { method: 'GET', path: '/api/fleet/issues/:id/activity', scope: 'read:state' },
  // PAN-4651 WI-23: a linked machine reads this machine's usage for fleet totals.
  { method: 'GET', path: '/api/costs/summary', scope: 'read:costs' },
  { method: 'GET', path: '/api/costs/request-digest', scope: 'read:costs' },
  // PAN-6010: the resolved display currency, for the dashboard and phone.
  { method: 'GET', path: '/api/costs/display-currency', scope: 'read:costs' },
  // PAN-6056: the Usage page's spend data and plan-window issues; a linked machine reads them for the machine filter.
  { method: 'GET', path: '/api/usage/spend', scope: 'read:costs' },
  { method: 'GET', path: '/api/usage/window-issues', scope: 'read:costs' },
  // PAN-4651 WI-25: resolved settings (secrets as set/not set) for a linked machine's Compare settings.
  { method: 'GET', path: '/api/settings/resolved', scope: 'read:settings' },
  // PAN-4651 WI-5: a linked machine follows (and stops) a worker it delegated here.
  { method: 'GET', path: '/api/workers/:id/status', scope: 'read:state' },
  { method: 'GET', path: '/api/workers/:id/files/:name', scope: 'read:state' },
  { method: 'POST', path: '/api/workers/:id/stop', scope: 'operate' },
  // PAN-4927 W-SELF1: self routes; the handler also requires an agent token (D-10).
  // PAN-6698: PR and CI state, and waits on it.
  { method: 'GET', path: '/api/github/pull-requests/by-issue/:issueId', scope: 'read:state' },
  { method: 'GET', path: '/api/github/pull-requests/:owner/:repo/:number', scope: 'read:state' },
  { method: 'GET', path: '/api/github/pull-requests/:owner/:repo/:number/wait', scope: 'read:state' },
  { method: 'GET', path: '/api/github/discussions/:owner/:repo/:number', scope: 'read:state' },
  // PAN-7396: what the dashboard knows about GitHub, for the deacon. Refused to isolated agents.
  { method: 'GET', path: '/api/github/local-state', scope: 'read:state' },
  { method: 'GET', path: '/api/github/ci/:owner/:repo', scope: 'read:state' },
  { method: 'GET', path: '/api/github/ci/:owner/:repo/wait', scope: 'read:state' },
  { method: 'GET', path: '/api/self/jobs/:id', scope: 'read:state' },
  { method: 'GET', path: '/api/self/jobs/:id/wait', scope: 'read:state' },
  // PAN-4938 (W-DEL1): delegation self routes; handlers also require an agent token (D-10).
  { method: 'POST', path: '/api/self/workers', scope: 'operate' },
  { method: 'GET', path: '/api/self/workers/:id/wait', scope: 'read:state' },
  { method: 'GET', path: '/api/self/workers', scope: 'read:state' },
  { method: 'GET', path: '/api/self/workers/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/self/workers/:id/stop', scope: 'operate' },
  { method: 'GET', path: '/api/self/workers/:id/files/:name', scope: 'read:state' },
  { method: 'POST', path: '/api/self/lanes', scope: 'operate' },
  { method: 'POST', path: '/api/self/skills', scope: 'operate' },
  { method: 'POST', path: '/api/self/lanes/wait', scope: 'read:state' },
  { method: 'POST', path: '/api/self/lanes/report', scope: 'tell' },
  // PAN-4927 W-SELF2: agent workflow routes; the handler also requires an agent token (D-10).
  { method: 'POST', path: '/api/self/tasks/claim', scope: 'tell' },
  { method: 'POST', path: '/api/self/tasks/done', scope: 'tell' },
  { method: 'POST', path: '/api/self/tasks/block', scope: 'tell' },
  { method: 'POST', path: '/api/self/done', scope: 'operate' },
  { method: 'POST', path: '/api/self/handoff', scope: 'tell' },
  { method: 'POST', path: '/api/self/worker-report', scope: 'tell' },
  // PAN-5754 WI-15 (D-16): routes an isolated agent's hooks and in-pane helpers call with its own
  // agent token. Each handler also requires the internal token or a token speaking for itself
  // (routes/self-or-internal.ts); classify-completion has no handler auth (docs/DASHBOARD-AUTH.md).
  { method: 'POST', path: '/api/agents/:id/heartbeat', scope: 'tell' },
  { method: 'POST', path: '/api/agents/:id/work-complete', scope: 'tell' },
  { method: 'POST', path: '/api/agents/:id/stuck', scope: 'tell' },
  { method: 'POST', path: '/api/agents/:id/plan-checklist', scope: 'tell' },
  { method: 'POST', path: '/api/agents/:id/classify-completion', scope: 'tell' },
  { method: 'POST', path: '/api/hooks/turn-complete', scope: 'tell' },
  { method: 'POST', path: '/api/hooks/user-prompt-submit', scope: 'tell' },
  { method: 'POST', path: '/api/hooks/permission-event', scope: 'tell' },
  { method: 'POST', path: '/api/memory/inject', scope: 'tell' },
  { method: 'POST', path: '/api/memory/session/start', scope: 'tell' },
  { method: 'POST', path: '/api/memory/turn', scope: 'tell' },
  { method: 'POST', path: '/api/internal/agents/:id/permissions/request', scope: 'tell' },
  { method: 'POST', path: '/api/conversations/:name/control-ack', scope: 'tell' },
  { method: 'POST', path: '/api/specialists/:name/auto-complete', scope: 'tell' },
  // The handler admits an agent token only as the issue's own planner, anything else needs admin.
  { method: 'POST', path: '/api/issues/:id/complete-planning', scope: 'operate' },
  { method: 'GET', path: '/api/agents/:id/runtime', scope: 'read:state' },
  { method: 'GET', path: '/api/agents/:id/skills', scope: 'read:state' },
  { method: 'GET', path: '/api/agents/:id/conversation', scope: 'read:conversations' },
  { method: 'GET', path: '/api/agents/:id/conversation/outline', scope: 'read:conversations' },
  { method: 'GET', path: '/api/agents/:id/conversation/questions', scope: 'read:conversations' }, // PAN-7670
  // PAN-5754 D-7: forwarded CLI verbs; the route enforces each verb's roles and issue itself.
  { method: 'POST', path: '/api/self/cli', scope: 'read:state' },
  // PAN-4927 W-SEC1: secret requests; the handler also requires an agent token (D-10).
  { method: 'POST', path: '/api/self/secret-requests', scope: 'tell' },
  { method: 'GET', path: '/api/self/secret-requests/:id/wait', scope: 'read:state' },
  // PAN-4927 W-LINK1: machine-link requests; the handler also requires an agent token (D-10).
  { method: 'POST', path: '/api/self/machine-link-requests', scope: 'tell' },
  { method: 'GET', path: '/api/self/machine-link-requests/:id/wait', scope: 'read:state' },
  // PAN-4927 W-MEM1: memory; the handler also requires an agent token (D-10).
  { method: 'POST', path: '/api/self/memory/facts', scope: 'tell' },
  { method: 'POST', path: '/api/self/memory/search', scope: 'read:state' },
  { method: 'GET', path: '/api/agent-requests', scope: 'read:conversations' },
  // PAN-7201: questions an agent asks without stopping. Answering and dismissing are the operator's:
  // a conversation's agent token holds `approve`, so the handler refuses it as well.
  { method: 'GET', path: '/api/questions', scope: 'read:conversations' },
  { method: 'POST', path: '/api/questions', scope: 'tell' },
  { method: 'POST', path: '/api/questions/:id/resolve', scope: 'tell' },
  { method: 'POST', path: '/api/questions/:id/answer', scope: 'approve' },
  { method: 'POST', path: '/api/questions/:id/dismiss', scope: 'approve' },
  // PAN-7881: messages of other people. The handler refuses every credential that is not a person's own,
  // also for the read, because no agent may see a text before the owner approved it.
  { method: 'GET', path: '/api/to-approve', scope: 'approve' },
  { method: 'GET', path: '/api/to-approve/:id/files/:n', scope: 'approve' }, // PAN-7891
  { method: 'POST', path: '/api/to-approve/notice-seen', scope: 'approve' },
  { method: 'POST', path: '/api/to-approve/:id/approve', scope: 'approve' },
  { method: 'POST', path: '/api/to-approve/:id/decline', scope: 'approve' },
  { method: 'POST', path: '/api/to-approve/:id/automatic', scope: 'approve' }, // PAN-8246, this one and the next three
  { method: 'POST', path: '/api/to-approve/:id/hold', scope: 'approve' },
  { method: 'POST', path: '/api/to-approve/:id/answer-first', scope: 'approve' },
  { method: 'POST', path: '/api/to-approve/people', scope: 'approve' },
  // PAN-6363: bot tasks; the handler admits only an agent token or a root credential as the sender.
  { method: 'POST', path: '/api/bot-tasks', scope: 'tell' },
  { method: 'GET', path: '/api/bot-tasks', scope: 'read:state' },
  // PAN-6363: the bot side; the handler admits only a bot caller (oauthClientId). The inbox row
  // comes before /:id because the first match wins. Claim and report inject text, so they are `tell`.
  { method: 'GET', path: '/api/bot-tasks/inbox', scope: 'read:state' },
  { method: 'GET', path: '/api/bot-tasks/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/bot-tasks/:id/claim', scope: 'tell' },
  { method: 'POST', path: '/api/bot-tasks/:id/report', scope: 'tell' },
  // PAN-8186: the bot directory. Creating and changing a managed bot has no row: root credentials only.
  { method: 'GET', path: '/api/managed-bots', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/find', scope: 'read:state' },
  // PAN-8200: how the operator arranged the bots. The service keeps one for each person.
  { method: 'GET', path: '/api/managed-bots/habits', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/layout', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/layout', scope: 'tell' },
  // PAN-8187: a scope only opens the door. Who may ask is a grant of the operator, and who may approve is the operator
  // in person; the service decides both. Adding a grant has no row (admin).
  { method: 'POST', path: '/api/managed-bots/:id/requests', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/jobs/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/jobs/:id/stop', scope: 'operate' },
  { method: 'GET', path: '/api/managed-bots/authority', scope: 'approve' },
  { method: 'POST', path: '/api/managed-bots/grants/:id/revoke', scope: 'approve' },
  { method: 'POST', path: '/api/managed-bots/effects', scope: 'tell' },
  { method: 'POST', path: '/api/managed-bots/effects/:id/decide', scope: 'approve' },
  // PAN-8188: the chats of the caller with a bot; the service decides who is in one. Adopting has no row (admin).
  { method: 'GET', path: '/api/managed-bots/chats', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/:id/chats', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/chats/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/chats/:id/messages', scope: 'tell' },
  { method: 'POST', path: '/api/managed-bots/chats/:id/files', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/files/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/chats/:id/invite', scope: 'tell' },
  { method: 'POST', path: '/api/managed-bots/chats/:id/remove', scope: 'tell' },
  { method: 'POST', path: '/api/managed-bots/chats/:id/state', scope: 'tell' },
  // PAN-8198: a bot that is shared with named people. Its membership decides. Inviting and changing people has no row (admin).
  { method: 'GET', path: '/api/managed-bots/shared', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/shared/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/invites/accept', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/:id/members', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/:id/shared', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/:id/shared', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/:id/shared/events', scope: 'read:state' },
  // PAN-8198: one bot asks another one. Whom it may ask is set by the operator, which has no row (admin).
  { method: 'POST', path: '/api/managed-bots/handoffs', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/handoffs', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/handoffs/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/handoffs/:id/cancel', scope: 'operate' },
  // PAN-8198: rooms of people and bots. Who is in one is set by the operator, which has no row (admin).
  { method: 'GET', path: '/api/managed-bots/rooms', scope: 'read:state' },
  // Named, because the next row would match it with a weaker scope.
  { method: 'GET', path: '/api/managed-bots/rooms/candidates', scope: 'admin' },
  { method: 'GET', path: '/api/managed-bots/rooms/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/rooms/:id/posts', scope: 'tell' },
  { method: 'POST', path: '/api/managed-bots/rooms/:id/files', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/rooms/files/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/rooms/:id/stop', scope: 'operate' },
  { method: 'POST', path: '/api/managed-bots/rooms/:id/delete', scope: 'operate' },
  // PAN-8189: the instructions and notes of a bot; the service decides who reads and writes which.
  { method: 'GET', path: '/api/managed-bots/:id/memory', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/:id/memory', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/memory/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/memory/:id/change', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/:id/context', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/abilities', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/abilities/skill', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/suggestions', scope: 'tell' },
  { method: 'POST', path: '/api/managed-bots/suggestions/:id/decide', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/:id/abilities', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/tools/:id/revoke', scope: 'approve' },
  // PAN-8190: the items of the bots. The service decides who sees and changes which.
  { method: 'GET', path: '/api/managed-bots/items', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/items/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/:id/items', scope: 'tell' },
  { method: 'POST', path: '/api/managed-bots/items/:id/change', scope: 'tell' },
  { method: 'POST', path: '/api/managed-bots/items/:id/state', scope: 'tell' },
  // PAN-8191: an issue or a pull request for a bot. The service decides who may send it and where it goes.
  { method: 'POST', path: '/api/managed-bots/:id/work', scope: 'tell' },
  { method: 'GET', path: '/api/managed-bots/work/targets', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/work', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/work/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/work/:id/stop', scope: 'operate' },
  // PAN-8199: the report of a specialist, with the projects that the caller may use. The service decides; sending a finding approves nothing.
  { method: 'GET', path: '/api/managed-bots/specialist', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/:id/specialist', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/:id/specialist', scope: 'tell' },
  // PAN-8192: `services/managed-bots/automation-rules.ts` decides who reads and changes a rule. Only the operator in person confirms one.
  { method: 'GET', path: '/api/managed-bots/rules', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/rules/rooms', scope: 'read:state' },
  { method: 'GET', path: '/api/managed-bots/rules/:id', scope: 'read:state' },
  { method: 'POST', path: '/api/managed-bots/:id/rules/preview', scope: 'tell' },
  { method: 'POST', path: '/api/managed-bots/:id/rules', scope: 'tell' },
  { method: 'POST', path: '/api/managed-bots/rules/:id/change', scope: 'tell' },
  // PAN-8193: the budget of a bot, for the operator. Changing it has no row (admin).
  { method: 'GET', path: '/api/managed-bots/:id/limits', scope: 'read:costs' },
  { method: 'GET', path: '/api/costs/managed-bots', scope: 'read:costs' },
  // POST /api/agent-requests/:id/secret, /decline and /linked have no row: root credentials only (D-4).
  // PAN-7797: Done or Decline for a sign-in; the handler takes only a person's session. Phones: PHONE_BROWSER_ROUTES.
  { method: 'POST', path: '/api/agent-requests/:id/sign-in', scope: 'admin' },
  { method: 'POST', path: '/api/agent-requests/:id/sign-in/open', scope: 'admin' },
  // PAN-2608 D-10: the eleven /api/projects/:projectKey/team* routes have no row (admin); their mutations also need a root session.
  // PAN-630: GET /api/projects/:projectKey/team/audit and GET|POST /api/projects/:projectKey/team/dashboard-access and
  // DELETE …/team/dashboard-access/:tokenId have no row (admin), like the PAN-2608 team routes; the POST and DELETE also need a root session.
  // PAN-630 D-6: GET /api/team/me, GET /api/team/projects/:projectKey/work and …/events, and POST …/issues/:issueId/start,
  // …/agents/:agentId/message and …/agents/:agentId/stop have no row (admin); a member credential
  // carries no scopes and reaches them only through the team member fence, judged by authorizeWorkspace in the route.
  // PAN-6520 D-14: GET /api/team/projects/:projectKey/queue and POST …/issues/:issueId/answer and …/issues/:issueId/owner have no row (admin); members reach them through the same fence.
  // PAN-6521: GET /api/team/inbox, POST /api/team/inbox/read and /api/team/preferences, GET|POST …/issues/:issueId/notes, POST …/issues/:issueId/subscription and POST /api/team/projects/:projectKey/presence have no row (admin); members reach them through the same fence.
  // PAN-4960: GET /api/account has no row (admin); POST /api/account/sign-in has no row (root credentials from this machine only); GET /oauth/account/callback is outside /api/.
  // PAN-4943 W-PR1: PR-link routes (PAN-3822), for the MCP link/watch tools.
  { method: 'GET', path: '/api/conversations/:name/pull-requests', scope: 'read:conversations' },
  { method: 'POST', path: '/api/conversations/:name/pull-requests', scope: 'tell' },
  { method: 'DELETE', path: '/api/conversations/:name/pull-requests', scope: 'tell' },
  { method: 'POST', path: '/api/conversations/:name/pull-requests/sync', scope: 'tell' },
  { method: 'GET', path: '/api/pull-requests', scope: 'read:state' },
  { method: 'GET', path: '/api/pull-requests/conversations', scope: 'read:state' },
  // PAN-4943 W-PR1 WI-6: self pull-request watch routes; the handlers also require an agent token (D-10).
  { method: 'POST', path: '/api/self/pull-request-watches', scope: 'tell' },
  { method: 'GET', path: '/api/self/pull-request-watches', scope: 'read:state' },
  { method: 'DELETE', path: '/api/self/pull-request-watches/:id', scope: 'tell' },
  { method: 'POST', path: '/api/self/pull-requests', scope: 'tell' },
  // PAN-8250, PAN-8348: the handlers take only a conversation's own token.
  { method: 'POST', path: '/api/self/chat-answer-files', scope: 'tell' },
  { method: 'POST', path: '/api/self/chat-messages', scope: 'tell' },
  // PAN-8349: the handler takes only an agent token.
  { method: 'POST', path: '/api/self/mcp-tools', scope: 'read:state' },
  // PAN-4650 WI-9: the owner's half of Pull here (a linked machine's operator only, checked by the routes).
  { method: 'POST', path: '/api/conversations/:name/release', scope: 'operate' },
  { method: 'GET', path: '/api/conversations/:name/release/transfer/:transferId', scope: 'operate' },
  { method: 'POST', path: '/api/conversations/:name/release/undo', scope: 'operate' },
  { method: 'POST', path: '/api/conversations/:name/release/complete', scope: 'operate' },
  // PAN-4650 WI-17: the dev-server ports a linked machine may preview.
  { method: 'GET', path: '/api/conversations/:name/preview-ports', scope: 'read:conversations' },
  // PAN-4650 FR-3: the rest of remote control a linked machine's operator drives
  // through the link proxy (images, tool bodies, diffs, jumps; switch model,
  // compact, effort, resume; image upload). Agent actors stay fenced off writes.
  { method: 'GET', path: '/api/conversations/:name/attachments/:file', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/tool-body/:toolUseId', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/tool-body/:toolUseId/pictures/:index', scope: 'read:conversations' }, // PAN-7375
  { method: 'GET', path: '/api/conversations/:name/message-locator', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/diffs', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/diffs/:turnId', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/changes', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/changes/lines', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/skills', scope: 'read:conversations' },
  { method: 'POST', path: '/api/conversations/:name/skills', scope: 'operate' },
  { method: 'POST', path: '/api/conversations/:name/upload-image', scope: 'tell' },
  // PAN-4835 D-7: the undo of upload-image.
  { method: 'POST', path: '/api/conversations/:name/delete-image', scope: 'tell' },
  // PAN-6034: Home's draft attachments, uploaded before the conversation exists.
  { method: 'POST', path: '/api/conversation-drafts/:draftId/upload-image', scope: 'tell' },
  { method: 'POST', path: '/api/conversation-drafts/:draftId/delete-image', scope: 'tell' },
  { method: 'POST', path: '/api/conversations/:name/switch-model', scope: 'operate' },
  { method: 'POST', path: '/api/conversations/:name/compact', scope: 'operate' },
  { method: 'POST', path: '/api/conversations/:name/thinking-level', scope: 'operate' },
  { method: 'POST', path: '/api/conversations/:name/resume', scope: 'operate' },
  // PAN-5091: the terminal-backend restart recovery offer and its Resume all.
  { method: 'GET', path: '/api/backend-restart-recovery', scope: 'read:conversations' },
  { method: 'POST', path: '/api/backend-restart-recovery/resume-all', scope: 'operate' },
  { method: 'POST', path: '/api/backend-restart-recovery/dismiss', scope: 'operate' },
  // PAN-7512: remember that a person answered the offer, keeping it.
  { method: 'POST', path: '/api/backend-restart-recovery/later', scope: 'operate' },
  // PAN-5803: stop a running Resume all, keeping the offer.
  { method: 'POST', path: '/api/backend-restart-recovery/stop', scope: 'operate' },
  // PAN-7396: the network's state, and what a low-data start held.
  { method: 'GET', path: '/api/network/status', scope: 'read:state' },
  { method: 'POST', path: '/api/network/resume-held', scope: 'operate' },
  // PAN-6054: plan usage (percentages are quota state, not dollars; agents and the Flywheel read headroom).
  { method: 'GET', path: '/api/plan-usage', scope: 'read:state' },
  // PAN-6264: the machine-wide notification pause; phones read and change it.
  { method: 'GET', path: '/api/notifications/pause', scope: 'read:state' },
  { method: 'POST', path: '/api/notifications/pause', scope: 'operate' },
  // PAN-8315: whether Home is simple or shows everything, for the whole Overdeck.
  { method: 'GET', path: '/api/home-view', scope: 'read:state' },
  { method: 'PUT', path: '/api/home-view', scope: 'operate' },
  // PAN-8316: the message that waits on the first screen, and the account it goes to.
  { method: 'GET', path: '/api/waiting-start', scope: 'read:conversations' },
  { method: 'POST', path: '/api/start-account', scope: 'operate' },
  // PAN-8317: the sign-in of a waiting conversation. Its answer can hold a one-time code, so reading needs `operate` too, and
  // both agent fences refuse it. `/api/sign-in/:program` is admin only: deliberately absent here.
  { method: 'GET', path: '/api/conversations/:name/sign-in', scope: 'operate' },
  { method: 'POST', path: '/api/conversations/:name/sign-in', scope: 'operate' },
  // PAN-8318: the files of a thing. Opening its folder is a person's act; both agent fences refuse it.
  { method: 'GET', path: '/api/conversations/:name/files', scope: 'read:conversations' },
  { method: 'POST', path: '/api/conversations/:name/files/open', scope: 'operate' },
  // PAN-8319: the page of a simple thing. Its tab and the person's own browser are a person's act, as above.
  { method: 'GET', path: '/api/conversations/:name/result', scope: 'read:conversations' },
  { method: 'GET', path: '/api/conversations/:name/result/picture', scope: 'read:conversations' }, // PAN-8320
  { method: 'POST', path: '/api/conversations/:name/result/tab', scope: 'operate' },
  { method: 'POST', path: '/api/conversations/:name/result/open', scope: 'operate' },
  { method: 'GET', path: '/api/things', scope: 'read:conversations' }, // PAN-8320: what was made in the simple view
  { method: 'POST', path: '/api/plan-usage/refresh', scope: 'operate' },
  // PAN-6058: the tightest limit, for /m and the desktop tray (passive: records no interest).
  { method: 'GET', path: '/api/plan-usage/tightest', scope: 'read:state' },
  // PAN-5856: sessions stopped at the usage-limit menu, Resume all and Stop.
  { method: 'GET', path: '/api/usage-limit-hold', scope: 'read:conversations' },
  { method: 'GET', path: '/api/connection-breaks', scope: 'read:conversations' }, // PAN-7651
  { method: 'POST', path: '/api/usage-limit-hold/resume-all', scope: 'operate' },
  { method: 'POST', path: '/api/usage-limit-hold/stop', scope: 'operate' },
  { method: 'POST', path: '/api/usage-limit-hold/:id/auto-continue', scope: 'operate' }, // PAN-6057
  { method: 'POST', path: '/api/usage-limit-hold/:id/resume', scope: 'operate' }, // PAN-6057
  { method: 'POST', path: '/api/conversations/:name/compact-and-send', scope: 'operate' }, // PAN-6057
  { method: 'POST', path: '/api/conversations/:name/restart', scope: 'operate' }, // PAN-8349
  // PAN-6517: budget holds. Explicit admin rows; the handlers also refuse every non-root credential.
  { method: 'GET', path: '/api/budgets/holds', scope: 'admin' },
  { method: 'POST', path: '/api/budgets/holds/:id/resume', scope: 'admin' },
  // PAN-5342: safe shutdown
  { method: 'GET', path: '/api/shutdown', scope: 'read:state' },
  { method: 'GET', path: '/api/shutdown/preview', scope: 'read:state' },
  { method: 'POST', path: '/api/shutdown', scope: 'admin' },
  { method: 'POST', path: '/api/shutdown/cancel', scope: 'admin' },
  { method: 'POST', path: '/api/shutdown/force-stop', scope: 'admin' },
  { method: 'POST', path: '/api/shutdown/force-all', scope: 'admin' },
  // PAN-8467: the trial of the first day; the handlers also refuse every caller that is not at this computer.
  { method: 'GET', path: '/api/trial', scope: 'admin' },
  { method: 'POST', path: '/api/trial/start', scope: 'admin' },
  { method: 'POST', path: '/api/trial/end', scope: 'admin' },
  { method: 'POST', path: '/api/trial/keep', scope: 'admin' },
  { method: 'POST', path: '/api/trial/delete', scope: 'admin' },
  // PAN-5845: the Resources page action door (preview → confirm token → execute).
  { method: 'POST', path: '/api/resources/actions/preview', scope: 'admin' },
  { method: 'POST', path: '/api/resources/actions/execute', scope: 'admin' },
  // PAN-4654: a linked machine reads this machine's version report for the fleet table.
  { method: 'GET', path: '/api/versions/self', scope: 'read:state' },
  // PAN-4654: an operator-level link starts, escalates or cancels this machine's
  // update job; the handler also requires the operator actor stamp (D-10).
  { method: 'POST', path: '/api/versions/self/update', scope: 'operate' },
  { method: 'DELETE', path: '/api/versions/self/update', scope: 'operate' },
  // PAN-4835: the phone app boots on the activity feed and answers its own self-service routes
  // (the handlers also require a phone credential).
  { method: 'GET', path: '/api/activity', scope: 'read:state' },
  // PAN-6732: the folded feed, and one issue's history.
  { method: 'GET', path: '/api/activity/feed', scope: 'read:state' },
  { method: 'GET', path: '/api/issues/:id/activity', scope: 'read:state' },
  { method: 'PUT', path: '/api/phones/self/push-key', scope: 'tell' },
  { method: 'PUT', path: '/api/phones/self/notification-preferences', scope: 'tell' },
  { method: 'DELETE', path: '/api/phones/self', scope: 'tell' },
  { method: 'GET', path: '/api/phones/self/appearance', scope: 'read:state' }, // PAN-7975
  // PAN-4927 W-CONN1: a connector's logout (the handler also requires a connector credential).
  { method: 'DELETE', path: '/api/connectors/self', scope: 'read:state' },
  // PAN-5069 FR-10: a connector reads its own record (the handler also requires a connector credential).
  { method: 'GET', path: '/api/connectors/self', scope: 'read:state' },
  // PAN-5188: file explorer download and upload (parent PRD PAN-5183 D-8: explicit admin).
  { method: 'GET', path: '/api/explorer/download', scope: 'admin' },
  { method: 'POST', path: '/api/explorer/upload', scope: 'admin' },
  // PAN-7858: files outside of the home folder; the handlers let only a person change a permission.
  { method: 'GET', path: '/api/explorer/outside', scope: 'admin' },
  { method: 'POST', path: '/api/explorer/outside/open', scope: 'admin' },
  { method: 'GET', path: '/api/explorer/outside/folders', scope: 'admin' },
  { method: 'POST', path: '/api/explorer/outside/folders', scope: 'admin' },
  { method: 'DELETE', path: '/api/explorer/outside/folders', scope: 'admin' },
  // PAN-5349: pan open resolves a path and publishes an open-path UI command.
  { method: 'POST', path: '/api/ui/open', scope: 'operate' },
  // PAN-5191: explorer edit workspaces (parent PRD PAN-5183 D-8: explicit admin).
  { method: 'GET', path: '/api/explorer/edit-workspaces/:workspaceId', scope: 'admin' },
  { method: 'GET', path: '/api/explorer/edit-workspaces/:workspaceId/changes', scope: 'admin' },
  { method: 'POST', path: '/api/explorer/edit-workspaces/:workspaceId/pr', scope: 'admin' },
  { method: 'POST', path: '/api/explorer/edit-workspaces/:workspaceId/merge', scope: 'admin' },
  { method: 'POST', path: '/api/explorer/edit-workspaces/:workspaceId/discard', scope: 'admin' },
  // PAN-5598: order books for agent and connector tokens.
  { method: 'GET', path: '/api/orders/backlog-candidates', scope: 'read:state' },
  { method: 'GET', path: '/api/orders', scope: 'read:state' },
  { method: 'POST', path: '/api/orders', scope: 'operate' },
  { method: 'GET', path: '/api/orders/:id', scope: 'read:state' },
  { method: 'PATCH', path: '/api/orders/:id', scope: 'operate' },
  { method: 'GET', path: '/api/orders/:id/preview-brief', scope: 'read:state' },
  { method: 'POST', path: '/api/orders/:id/start', scope: 'operate' },
  { method: 'POST', path: '/api/orders/:id/items', scope: 'operate' },
  { method: 'POST', path: '/api/orders/from-epic', scope: 'operate' },
  { method: 'PATCH', path: '/api/orders/:id/items/:issue', scope: 'operate' },
  { method: 'DELETE', path: '/api/orders/:id/items/:issue', scope: 'operate' },
  // PAN-5683: skill packs for agent tokens (MCP list/preview/add/set_skill_pack). The listing is read:state
  // because agent tokens never hold read:settings; GET /api/skills/overrides keeps the admin default.
  { method: 'GET', path: '/api/skills/packs/available', scope: 'read:state' },
  { method: 'POST', path: '/api/skills/packs/preview', scope: 'operate' },
  { method: 'POST', path: '/api/skills/packs', scope: 'operate' },
  { method: 'PUT', path: '/api/skills/overrides', scope: 'operate' },
  // PAN-6152: running conversations the Skills page's live-load notice can refresh; same scope as GET /api/conversations/:name/skills.
  { method: 'GET', path: '/api/skills/running-conversations', scope: 'read:conversations' },
  // PAN-6037: browser host (P1). admin until P6 adds agent browser access.
  { method: 'GET', path: '/api/browser/status', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/engine/install', scope: 'admin' },
  { method: 'GET', path: '/api/browser/tabs', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs', scope: 'admin' },
  { method: 'GET', path: '/api/browser/tabs/:tabId', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/tabs/:tabId', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/navigate', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/reload', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/history', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/load', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/render', scope: 'admin' }, // PAN-6050 FR-6
  // PAN-6044: browser profiles and site settings (P8). admin until P6.
  { method: 'GET', path: '/api/browser/profiles', scope: 'admin' },
  { method: 'POST', path: '/api/browser/profiles', scope: 'admin' },
  { method: 'PATCH', path: '/api/browser/profiles/:profileId', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/profiles/:profileId', scope: 'admin' },
  { method: 'POST', path: '/api/browser/profiles/:profileId/clear-cookies', scope: 'admin' },
  { method: 'PUT', path: '/api/browser/profile-bindings', scope: 'admin' },
  { method: 'GET', path: '/api/browser/settings', scope: 'admin' },
  { method: 'PUT', path: '/api/browser/settings', scope: 'admin' },
  // PAN-6045: cookie import (P9). Cookies are operator secrets: never an agent's.
  { method: 'GET', path: '/api/browser/cookie-import/sources', scope: 'admin' },
  { method: 'POST', path: '/api/browser/cookie-import/check', scope: 'admin' },
  { method: 'POST', path: '/api/browser/cookie-import/open-full-disk-access', scope: 'admin' },
  { method: 'POST', path: '/api/browser/cookie-import/:checkId/run', scope: 'admin' },
  { method: 'GET', path: '/api/browser/cookie-import/:checkId', scope: 'admin' },
  // PAN-6048: browser extensions (P12). People install, turn on and approve; agents never do (D-11).
  { method: 'GET', path: '/api/browser/extensions', scope: 'admin' },
  { method: 'PUT', path: '/api/browser/extensions/settings', scope: 'admin' },
  { method: 'POST', path: '/api/browser/extensions/preview', scope: 'admin' },
  { method: 'POST', path: '/api/browser/extensions/check-updates', scope: 'admin' },
  { method: 'POST', path: '/api/browser/extensions', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/extensions/:extensionId', scope: 'admin' },
  { method: 'POST', path: '/api/browser/extensions/:extensionId/reload', scope: 'admin' },
  { method: 'PUT', path: '/api/browser/extensions/:extensionId/profiles/:profileId', scope: 'admin' },
  { method: 'POST', path: '/api/browser/extensions/:extensionId/update', scope: 'admin' },
  { method: 'POST', path: '/api/browser/extensions/:extensionId/options', scope: 'admin' },
  { method: 'GET', path: '/api/browser/extensions/:extensionId/icon', scope: 'admin' },
  // PAN-6046: saved passwords (P10). Person-only on top of admin (routes/browser-passwords.ts, D-8).
  { method: 'GET', path: '/api/browser/passwords/status', scope: 'admin' },
  { method: 'GET', path: '/api/browser/passwords/:profileId/entries', scope: 'admin' },
  { method: 'POST', path: '/api/browser/passwords/:profileId/entries', scope: 'admin' },
  { method: 'PUT', path: '/api/browser/passwords/:profileId/entries/:entryId', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/passwords/:profileId/entries/:entryId', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/passwords/:profileId/entries', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/passwords/:profileId/never', scope: 'admin' },
  { method: 'POST', path: '/api/browser/passwords/reauth', scope: 'admin' },
  { method: 'POST', path: '/api/browser/passwords/:profileId/entries/:entryId/reveal', scope: 'admin' },
  { method: 'GET', path: '/api/browser/passwords/import/sources', scope: 'admin' },
  { method: 'POST', path: '/api/browser/passwords/:profileId/import/browser', scope: 'admin' },
  { method: 'POST', path: '/api/browser/passwords/:profileId/import/csv', scope: 'admin' },
  // PAN-6196: agents.isolation is the operator's switch; never an agent's.
  { method: 'GET', path: '/api/agent-isolation/settings', scope: 'admin' },
  { method: 'PUT', path: '/api/agent-isolation/settings', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/reopen', scope: 'admin' },
  { method: 'GET', path: '/api/browser/sites', scope: 'admin' },
  { method: 'PUT', path: '/api/browser/sites/permissions', scope: 'admin' },
  { method: 'PUT', path: '/api/browser/sites/display', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/sites/certificates/:id', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/permission', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/certificate/trust', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/file-chooser/:chooserId', scope: 'admin' },
  // PAN-6047: dev-server discovery; the handler resolves the caller and checks its scopes.
  { method: 'GET', path: '/api/browser/dev-servers', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/dev-servers/stop', scope: 'admin' },
  // PAN-6047 WI-17: the machine door; the handlers take only a machine credential.
  { method: 'GET', path: '/api/machines/dev-servers', scope: 'read:state' },
  { method: 'POST', path: '/api/machines/dev-servers/stop', scope: 'operate' },
  // PAN-6049: docked DevTools. GET /api/browser/devtools/:revision/* (frontend files) cannot be
  // listed: a :param matches one segment and the table has no wildcard, so it falls to the admin
  // default below, which is its intended scope. /ws/browser-devtools needs admin like every /ws/*.
  { method: 'POST', path: '/api/browser/tabs/:tabId/devtools', scope: 'admin' },
  // PAN-6042: agent browser control (P6). Reads read:state, writes tell; the handler admits only agent tokens and root (D-3).
  { method: 'GET', path: '/api/browser/agent/status', scope: 'read:state' },
  { method: 'GET', path: '/api/browser/agent/tabs', scope: 'read:state' },
  // PAN-6041: the unsent Design Mode notes of the caller's in-scope tabs.
  { method: 'GET', path: '/api/browser/agent/notes', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/agent/open', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/close', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/release', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/navigate', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/snapshot', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/agent/screenshot', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/agent/act', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/query', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/agent/evaluate', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/wait', scope: 'read:state' },
  // PAN-6048 (D-11): agents list and restart extensions; they never install, turn on or grant.
  { method: 'GET', path: '/api/browser/agent/extensions', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/agent/extensions/:extensionId/reload', scope: 'tell' },
  // PAN-7797: an agent asks for a sign-in on its tab and waits for the end.
  { method: 'POST', path: '/api/browser/agent/sign-in', scope: 'tell' },
  { method: 'GET', path: '/api/browser/agent/sign-in/:id/wait', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/agent/dialog', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/resize', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/appearance', scope: 'tell' },
  // PAN-6043: agent observe and environment (P7).
  { method: 'POST', path: '/api/browser/agent/console', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/agent/network', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/agent/capture', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/intercept', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/emulate', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/cookies', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/storage', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/clipboard', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/pdf', scope: 'read:state' },
  { method: 'POST', path: '/api/browser/agent/download', scope: 'tell' },
  { method: 'POST', path: '/api/browser/agent/recording', scope: 'tell' },
  { method: 'GET', path: '/api/browser/agent-access', scope: 'admin' },
  { method: 'PUT', path: '/api/browser/agent-access', scope: 'admin' },
  // PAN-6039: browser history (P3). admin until P6.
  { method: 'GET', path: '/api/browser/history', scope: 'admin' },
  { method: 'POST', path: '/api/browser/history', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/history', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/history/:entryId', scope: 'admin' },
  // PAN-7711: the tabs of all owners. Not for phones, agents or linked machines.
  { method: 'GET', path: '/api/browser/open-tabs', scope: 'admin' },
  { method: 'POST', path: '/api/browser/open-tabs/close-finished', scope: 'admin' },
  { method: 'GET', path: '/api/browser/closed-tabs', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/closed-tabs/:closedTabId', scope: 'admin' },
  // PAN-6039: browser downloads (P3). admin until P6.
  { method: 'GET', path: '/api/browser/tabs/:tabId/downloads/:downloadId', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/downloads/:downloadId/cancel', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/downloads/:downloadId/reveal', scope: 'admin' },
  // PAN-6052 (P16): a person's screenshots and recordings, and the captures folder.
  { method: 'POST', path: '/api/browser/tabs/:tabId/screenshot', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/recording', scope: 'admin' },
  { method: 'GET', path: '/api/browser/captures', scope: 'admin' },
  { method: 'GET', path: '/api/browser/captures/:name', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/captures/:name', scope: 'admin' },
  { method: 'POST', path: '/api/browser/captures/:name/reveal', scope: 'admin' },
  { method: 'POST', path: '/api/browser/captures/prune', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/share-artifact', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/drop/:dropId', scope: 'admin' },
  // PAN-6040: Design Mode notes and captures (routes/browser-design.ts).
  { method: 'POST', path: '/api/browser/tabs/:tabId/design/capture', scope: 'admin' },
  { method: 'GET', path: '/api/browser/tabs/:tabId/notes', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/notes', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/tabs/:tabId/notes', scope: 'admin' },
  { method: 'DELETE', path: '/api/browser/tabs/:tabId/notes/:noteId', scope: 'admin' },
  { method: 'GET', path: '/api/browser/tabs/:tabId/notes/:noteId/screenshot', scope: 'admin' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/note-images', scope: 'admin' },
  // PAN-6041: copies notes' files to a send target's folder before delivery.
  { method: 'POST', path: '/api/browser/tabs/:tabId/notes/prepare', scope: 'admin' },
  // PAN-5321: POST /api/merge-train/policy/:issueId has no row on purpose. It writes the
  // operator grant labels auto-merge / hold-for-uat, so it keeps the admin default, which no
  // agent token holds. Never add a row that gives it an agent scope.
];

/**
 * `/ws/terminal` needs `operate`; every other WebSocket path keeps the `admin` default, except
 * `/ws/browser` (admin, or a paired phone with `operate`) and `/ws/browser-device-tunnel` (phones
 * only), which check their own credentials (PAN-6051).
 */
export const WS_TERMINAL_SCOPE: AccessTokenScope = 'operate';

/**
 * `/ws/rpc` methods a non-admin credential may call, by RPC tag (PAN-4645
 * D-4645-14). Any method absent here needs `admin`. The upgrade itself needs
 * one of `WS_RPC_UPGRADE_SCOPES`.
 */
export const RPC_METHOD_SCOPES: Readonly<Record<string, AccessTokenScope>> = {
  // PAN-4835: the snapshot and replay every dashboard client boots on (phone app, linked machines, tokens).
  'pan.getSnapshot': 'read:state',
  'pan.replayEvents': 'read:events',
  'pan.subscribeConversationMessages': 'read:conversations',
  'pan.subscribeDomainEvents': 'read:events',
  'pan.subscribeUiCommands': 'read:events',
  // PAN-7208: every client that can open the event stream can call this; a refused call would end all its streams.
  'pan.subscribeTokenRate': 'read:events',
  // PAN-7177: the scope of `GET /api/page-status`, which a page reads before it calls this.
  'pan.subscribePageStatus': 'read:state',
};
export const WS_RPC_UPGRADE_SCOPES: ReadonlyArray<AccessTokenScope> = ['read:events', 'read:conversations'];

/** PAN-4887 D-1: the scope a paired phone needs to open `/ws/linked/<environmentId>/rpc` through its own channel. */
export const WS_LINKED_RPC_PHONE_SCOPE: AccessTokenScope = 'read:conversations';

/** The RPC tags of `PanRpcGroup` that `scopes` may call, sorted. `admin` allows every tag. */
export function allowedRpcTags(scopes: readonly string[]): string[] {
  return [...PanRpcGroup.requests.keys()]
    .filter((tag) => scopeSatisfies(scopes, RPC_METHOD_SCOPES[tag] ?? 'admin'))
    .sort();
}

/**
 * The request path as the gate judges it, or `null` when the gate must refuse the request (400).
 *
 * PAN-5687: the gate judges exactly the segments the router (find-my-way) matches, and never
 * rewrites the path into a different one:
 * - only origin-form targets (`/…`); an absolute-form target (`http://host/…`) is refused, since
 *   the router strips its scheme and host without resolving `..` while a URL parser resolves it;
 * - the path ends at the first `?`, `;` or `#`, where the router ends it;
 * - repeated slashes collapse, as the router's `ignoreDuplicateSlashes` collapses them;
 * - the judged path is lowercased, because the router matches case-insensitively, so the scope
 *   table and the allowlists see the route the router runs (`gatePathnameCased` keeps the case,
 *   for the agent fence, which looks up a conversation by the name the handler receives);
 * - a segment that decodes (once, or repeatedly) to `.` or `..`, or holds `/`, `\` or NUL after
 *   decoding, or cannot be decoded, is refused. The one exception is a linked conversation name
 *   (below). A trailing slash is kept.
 */
export function gatePathname(url: string): string | null {
  return gatePathnameCased(url)?.toLowerCase() ?? null;
}

/**
 * `gatePathname` before the case fold: the router's params keep their case, so a
 * conversation or lane name here is the one the handler receives (PAN-5747).
 */
export function gatePathnameCased(url: string): string | null {
  const path = routerRawPath(url);
  if (path === null) return null;
  const raws = path.split('/').slice(1);
  const segments: string[] = [];
  for (const raw of raws) {
    if (raw === '') continue; // `//` collapses; a trailing slash is kept below
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    // A linked conversation name `@<machine>/<conversation>` travels as one encoded segment right
    // after /api/conversations (the router hands it to :name and the linked proxy splits it) or
    // /conv (the dashboard page); the gate judges its two parts, each held to the same rules.
    const lower = segments.map((s) => s.toLowerCase());
    const linkedPrefix = (lower.length === 2 && lower[0] === 'api' && lower[1] === 'conversations')
      || (lower.length === 1 && lower[0] === 'conv');
    const linked = linkedPrefix ? /^(@[^/]+)\/([^/]+)$/.exec(segment) : null;
    if (linked) {
      if (isAmbiguousSegment(linked[1]!) || isAmbiguousSegment(linked[2]!)) return null;
      segments.push(linked[1]!, linked[2]!);
      continue;
    }
    if (isAmbiguousSegment(segment)) return null;
    segments.push(segment);
  }
  const trailing = path.endsWith('/') && segments.length > 0 ? '/' : '';
  return `/${segments.join('/')}${trailing}`;
}

/**
 * The request path exactly as the router reads it, still percent-encoded: an origin-form target
 * up to the first `?`, `;` or `#`. `null` for any other target.
 *
 * Code that acts on a request path outside a route handler (a middleware, a peer-rule exception)
 * must read the path through this function or `gatePathnameCased`, never through `new URL()`:
 * a URL parser resolves `.` and `..` segments and does not end the path at `;`, so it can name a
 * different path from the one the gate judged and the router runs.
 */
export function routerRawPath(url: string): string | null {
  if (!url.startsWith('/')) return null;
  const end = url.slice(1).search(/[?;#]/);
  return end === -1 ? url : url.slice(0, end + 1);
}

/** A decoded segment the router and a handler could read as more than one segment, or as a step up. */
function isAmbiguousSegment(segment: string): boolean {
  let current = segment;
  for (let depth = 0; depth < 4; depth++) {
    if (current === '.' || current === '..' || /[/\\\0]/.test(current)) return true;
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return false;
    }
    if (next === current) return false;
    current = next;
  }
  return true;
}

export function pathMatches(pattern: string, pathname: string): boolean {
  const expected = pattern.split('/');
  const actual = pathname.split('/');
  if (expected.length !== actual.length) return false;
  // PAN-5687: literal segments compare case-insensitively, as the router matches.
  return expected.every((segment, index) => (segment.startsWith(':') ? actual[index] !== '' : segment.toLowerCase() === actual[index]!.toLowerCase()));
}

/**
 * PAN-6051 D-1: the `admin` browser routes a paired phone may also use (the browser viewer).
 * The table above keeps them at `admin`; `phone-browser-access.ts` admits a `phone`
 * credential with `operate` to exactly these rows. The `/ws/browser` upgrade is
 * judged by `authorizeBrowserViewerUpgrade` (`ws-auth.ts`), not by this list.
 */
export const PHONE_BROWSER_ROUTES: ReadonlyArray<{ readonly method: string; readonly path: string }> = [
  { method: 'GET', path: '/api/browser/tabs' },
  { method: 'POST', path: '/api/browser/tabs' },
  { method: 'GET', path: '/api/browser/tabs/:tabId' },
  { method: 'DELETE', path: '/api/browser/tabs/:tabId' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/permission' },
  { method: 'POST', path: '/api/browser/tabs/:tabId/file-chooser/:chooserId' },
  { method: 'GET', path: '/api/browser/tabs/:tabId/downloads/:downloadId' },
  { method: 'GET', path: '/api/browser/profiles' },
  { method: 'GET', path: '/api/browser/settings' },
  // PAN-7797: the sign-in screen's Done and Decline, and its page opened again when it is gone.
  { method: 'POST', path: '/api/agent-requests/:id/sign-in' },
  { method: 'POST', path: '/api/agent-requests/:id/sign-in/open' },
];

/** True when `METHOD pathname` is a {@link PHONE_BROWSER_ROUTES} row. */
export function isPhoneBrowserRoute(method: string, pathname: string): boolean {
  return PHONE_BROWSER_ROUTES.some((row) => row.method === method && pathMatches(row.path, pathname));
}

const LINKED_CONVERSATION_PREFIX = '/api/conversations/@';

/**
 * The scope a registry credential needs for `METHOD pathname`; unlisted routes need `admin`.
 * PAN-4651 D-4651-17: a linked conversation `/api/conversations/@<machine>/<rest>`
 * needs what `/api/conversations/<rest>` needs here, so a token's scopes reach
 * the same surfaces on a linked machine. The proxy refuses channel callers
 * itself (no chained hops), since this mapping lifts the old admin-only guard.
 */
export function requiredScopeFor(method: string, pathname: string): AccessTokenScope {
  let path = pathname;
  if (path.startsWith(LINKED_CONVERSATION_PREFIX)) {
    const segments = path.split('/');
    if (segments.length < 6) return 'admin';
    path = [...segments.slice(0, 3), ...segments.slice(4)].join('/');
  }
  const row = ROUTE_SCOPES.find((entry) => entry.method === method && pathMatches(entry.path, path));
  return row?.scope ?? 'admin';
}

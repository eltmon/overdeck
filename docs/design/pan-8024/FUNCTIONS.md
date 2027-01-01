# Issue views: what goes where, and what each view can do today

State of 2026-12-29, before the epic #8024. Line numbers may have moved. The design is proposal A in `proposals.html`.

## Rules

1. A click on an issue opens the side drawer, wherever the issue is shown.
2. One set of words. The words of the left column and the phone stay, such as "Planned, not started" or "In review". The group names on the phone stay too. All other word lists go. First the wrong state from the example must be repaired.
3. One Start. It always says what happened. Warnings can be accepted. Without a plan it asks how to plan.
4. One question card in every place, with the choices, and it says so when an answer did not arrive.
5. Merging always asks first. Closing several issues asks too.
6. The issue's own text is always there, also after the plan is written.

## What happens to every view

| View today | In the new design |
|---|---|
| Side drawer | The one issue view. It gets the plain top part. |
| Simple issue page | **Goes.** Its sentence, question and button become the top of the drawer. |
| Issue tab in the project, own window | The same view, large. |
| The address of an issue | Opens the large view, for everybody. |
| Ticket page for many repositories | **Goes.** Becomes a tab "Repositories" in the issue. Old addresses lead there. |
| Terminal and plan | **Goes.** Becomes a tab "Folder" in the large view. Folders without an issue keep their page. |
| Epic page | A ticket opens the drawer. |
| Phone screens | Same words. A tap opens the full-screen issue. Their new design is planned separately (PAN-7941, the phone app). |
| Hover card | On every list, with the plain sentence. |
| Backlog side panel | **Goes.** Becomes "Why it waits" in the drawer. |
| God View panel | **Goes.** A click opens the drawer. |
| Issue block on the Agents page | **Goes.** One line with state and link remains. |
| Unfolded row in the left column | Shows agents and conversations. The buttons are in the drawer. |
| Left column, project home | Same rows. A click opens the drawer; "Full page" opens the tab. |
| Board and List | One page, two layouts, the same filters. |
| Loop | **Gone** (PAN-8037). Questions are on Home, pull requests in Work, Merge. |
| Awaiting merge, merge train | **Goes.** Becomes "Merge" in Work, train included. |
| Backlog | With forecast. |
| Order books | **Goes.** Become a part of Backlog. |
| Home, Simple and Advanced | **Goes.** One Home. A small switch adds agent and cost columns. |
| Flywheel | The loop, its requests and its conversation. The step board becomes a filter in Work. |
| Activity | A click opens the drawer, the arrow unfolds. |
| Search window and Ctrl+K | **Goes.** One window for both keys. |
| Agents, Resources, Usage, Analytics, God View, Workspaces, To approve | Every issue ID opens the drawer. |
| Start an issue window | The one place to pick any issue and start it. Uses the one Start. |
| "Needs you" in the top bar | You can answer right in it. |
| Live tab of the dock | Each agent gets a link to its issue. |
| Links in conversations | Every issue number is a link and opens the drawer. |
| Links from outside | Open the large view on a desktop, the phone screen on a phone. |

## Where the functions of the removed views go

### Simple issue page

| Function | New place |
|---|---|
| The next step as one button: merge, start, get unstuck, fix the findings | Top of the drawer |
| See what changed | Tab Changes |
| Answer a question, with the piece of terminal when the question cannot be quoted | Question card at the top |
| Write to the agent | Message box at the bottom, now the full one |
| The work told in sentences, the usual time of a step, the browser pages of the agent | Overview, "Latest"; the full story in tab Conversation, choice "Short" |
| Show who is talking: work agent, planner, reviewer | Tab Conversation |
| Get help | Actions menu |
| The switch between Simple and Advanced | Ends |

### Ticket page for many repositories

| Function | New place |
|---|---|
| Pull request, checks, changed files and review for each repository | Tab Repositories |
| Collect pull requests, add a repository | Tab Repositories |
| Linked conversations | Tab Conversation |
| Ways to other places | Button Tracker, tab Folder |

### Terminal and plan

| Function | New place |
|---|---|
| Git: state against main, fetch, update from main | Tab Folder |
| Run, restart, stop the app; change the command | Tab Folder |
| Files and editor, terminal, memory notes, time lapse | Tab Folder |
| Conversations of this folder | Tab Conversation |
| Folders without an issue | Keep this page |

### Backlog side panel

| Function | New place |
|---|---|
| Start now, plan, plan again, unpark, close what is already done | Top of the drawer; the rest in Actions |
| What it waits for: confirm, remove, add | Overview, "Why it waits" |
| Code areas and "one at a time" | Overview, "Why it waits" |
| Release, park, blocks main, its turn: in order, first, never | Actions, "Plan ahead" |
| The objection of the check: read, dismiss, park | Overview, "Why it waits" |
| All other actions | Actions menu |

### God View panel

| Function | New place |
|---|---|
| Open the issue, tracker, close | Drawer |
| Agents with model, how lively they are, how fresh the state is, the last events | Tabs Conversation and Activity |

### Issue block on the Agents page

| Function | New place |
|---|---|
| Actions, open the issue, write to the agent | Drawer |
| Can it merge, is it pushed, how far is it from main | Tab Changes |
| Who started the agent | One line on the Agents page |

### Buttons in the unfolded row, left column

| Function | New place |
|---|---|
| Start, resume, merge | Top of the drawer |
| Start and open the app, test stack: logs, rebuild, restart, stop, remove | Overview, "Test stack" |
| Clean up a closed issue, full screen | Actions, "Full page" |
| Menu of an agent row: pause, resume, stop, restart with another model, wipe | Stays in the left column |

### Loop

Moved with PAN-8037. The page is gone, and `/loop` and `/work/loop` lead to Home.

| Function | New place |
|---|---|
| Start; without a plan it plans and then builds | Moved: "Plan and start…", everywhere |
| Answer and approve with the keyboard | Moved: Home and drawer, the same keys |
| Pull requests, merge, acceptance results | Moved: Work, Merge |
| Issues, questions and pull requests side by side | Ended |

### Awaiting merge

Moved with PAN-8036. The page is gone, and `/awaiting-merge` leads to Work, Merge.

| Function | New place |
|---|---|
| Merge, retry, cancel, schedule again, ship the version | Moved: Work, Merge |
| Force an approval or a merge | Moved: Work, Merge; and Danger in the drawer |
| Try the change first, batches, rebuild, what to test | Moved: Work, Merge |
| Merge train on or off, for all or one project | Moved: Work, Merge |
| Merge by itself, or hold for me | Moved: Work, Merge; and Overview |

### Order books

| Function | New place |
|---|---|
| Queue, draft, archive, restore, pause and resume pickup | Backlog, Order books |
| Add and remove issues, together or one at a time, options | Backlog, Order books |
| Start the Flywheel, choose homes | Backlog, Order books |

### Home, Advanced

| Function | New place |
|---|---|
| Merge, start, plan, resume, recover, fix the findings | The one button of the row and of the drawer |
| Open changes, terminal, conversation | Tabs in the drawer |
| Columns for agent and cost | Button on Home, "Show agents and cost" |

### Second search window

| Function | New place |
|---|---|
| Find closed issues too, open in the tracker | In the one search window |

## Every view today, with its buttons

### Simple task page (`simple-issue-page`)

- Code: components/simple/SimpleIssuePage.tsx
- Address: /issues/&lt;ID> while the mode is Simple (localStorage overdeck:ui-mode) and the URL has no ?agent=
- A click on the issue: title: nothing (this is the issue); how: plain heading, components/simple/SimpleIssuePage.tsx:152; other: "Advanced — the machinery behind this task" opens the drawer on Overview (:245). "Answer in the terminal" opens the drawer on the agent's terminal (:167). "My work" goes back to / (:270). Simple | Advanced switches the whole app (:144).
- **Merge to main**: via: components/simple/SimpleIssuePage.tsx:109; call: POST /api/issues/:id/merge; confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog. The button text follows the pending state.
- **Start work**: via: components/simple/SimpleIssuePage.tsx:111; call: POST /api/agents {issueId}; confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Get it unstuck**: via: components/simple/SimpleIssuePage.tsx:119; call: POST /api/agents/:id/recover; confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Tell the agent to fix them**: via: components/simple/SimpleIssuePage.tsx:126; call: POST /api/agents/:id/tell {message: "Please address the review findings and get this back to green."}; confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **See what changed**: via: components/simple/SimpleIssuePage.tsx:131; call: window.open(PR url); confirm: none; feedback: New browser tab; no button when there is no PR.
- **Answer**: via: components/simple/SimpleIssuePage.tsx:133; call: only puts the cursor in the message box; confirm: none; feedback: Nothing.
- **Tell the agent something**: via: components/simple/SimpleIssuePage.tsx:193; call: only puts the cursor in the message box; confirm: none; feedback: Nothing.
- **Send (➤)**: via: components/simple/SimpleIssuePage.tsx:93; call: POST /api/agents/:id/answer-question {answers:[text]} when a question is open, else POST /api/agents/:id/tell {message}; confirm: none; feedback: The box is emptied before the result is known; success says nothing; failure: alert dialog.
- **Send answer (question card)**: via: components/simple/SimpleIssuePage.tsx:176; call: POST /api/agents/:id/answer-question {answers:[text]}; confirm: none; feedback: The card changes to "Answer sent"; failure: alert dialog.
- **Answer in the terminal**: via: components/simple/SimpleIssuePage.tsx:167; call: navigateToDecisionSubject(view: terminal); confirm: none; feedback: The drawer opens on the terminal.
- **Advanced — the machinery behind this task**: via: components/simple/SimpleIssuePage.tsx:245; call: openIssue(id, 'overview'); confirm: none; feedback: The drawer slides over this page.
- **Simple | Advanced**: via: components/simple/parts.tsx:29; call: setMode(mode); confirm: none; feedback: The page is replaced, see oddities.
- **Get help**: via: components/simple/SimpleIssuePage.tsx:255; call: external link; plain text without a link when no help address is known; confirm: none; feedback: New tab.
- **Browser tab link**: via: components/simple/SimpleBrowserTabs.tsx; call: full-screen browser tab over the page; confirm: none; feedback: Overlay.

### Issue side panel (`issue-drawer`)

- Code: components/drawer/IssueDrawer.tsx
- Address: ?issue=&lt;ID>&tab=&lt;tab>&agent=&lt;id> on any dashboard page; /issues/&lt;ID> in Advanced mode; /issues/&lt;ID>?agent=&lt;id> in both modes
- A click on the issue: title: nothing (this is the issue); how: plain heading in components/issue-view/IssueTitleRow.tsx:51; other: Tracker icon opens the tracker in a new tab. Closes by X, Escape or a click beside it. No button leads from here to the Stage tab.
- **Actions menu (registry)**: key: *; via: components/issue-view/IssueNextStep.tsx:58; call: IssueActionMenu mode=next-step; endpoints in lib/issueActions.ts; confirm: merge: dialog; closeOut, resetIssue, destroyWorkspace, cancel: typed; plan, tell, open, restartAgent: own dialog; the rest none; feedback: Per key (useIssueActions.ts onSuccess/onError): silent on success for most keys; toasts only for requestReview ("&lt;ID>: review requested"), pause (warning only), unpause, resumeSession, runOnDeft/backToOverdeck ("Switching &lt;ID> to …") and addToOrderBook ("&lt;ID> added to the order book"). Failure: alert dialog with the server text; 409 with a resumable session: Resume / Start fresh dialog.
- **Plan…**: key: plan; via: components/issue-view/issueNextSteps.ts:33; call: opens PlanDialog -> POST /api/issues/:id/start-planning {startDocker,workspaceLocation,shadowMode,model,harness,effort,auto,autoStart}; confirm: dialog; feedback: The dialog streams the setup steps, then shows the planner's terminal; a refusal shows its error step.
- **Start work**: key: startAgent; via: components/issue-view/issueNextSteps.ts:26; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: Success: nothing said. Failure: alert dialog. 409 with a resumable session: recovery dialog.
- **Accept plan**: key: donePlanning; via: components/issue-view/issueNextSteps.ts:34; call: POST /api/issues/:id/complete-planning; confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Release for pickup**: via: components/issue-view/IssueNextStep.tsx:46; call: POST /api/backlog/sequence/labels {issueId, released:true}; confirm: none; feedback: Nothing in either case: the response status is never checked (usePickupState.ts toggleLabel).
- **Open pull request**: key: viewPr; via: components/IssueActionMenu/useIssueActions.ts:457; call: window.open(PR url); confirm: none; feedback: A new browser tab.
- **Resume**: key: resumeSession; via: components/issue-view/issueNextSteps.ts:40; call: POST /api/agents/:agentId/resume; confirm: none; feedback: Toast with the real outcome (toastResumeOutcome); failure: alert dialog.
- **Restart agent…**: key: restartAgent; via: components/issue-view/issueNextSteps.ts:40; call: POST /api/agents/:agentId/restart; confirm: dialog; feedback: The dialog asks: keep its memory or a fresh session. Then silent; failure: alert.
- **Merge to main**: key: merge; via: components/issue-view/issueNextSteps.ts:42; call: POST /api/issues/:id/merge; confirm: dialog; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Close out**: key: closeOut; via: components/issue-view/issueNextSteps.ts:44; call: POST /api/issues/:id/close-out; confirm: typed; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Reopen**: key: reopen; via: components/issue-view/IssueNextStep.tsx:43; call: POST /api/issues/:id/reopen; confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Plan / Work / Review / Test / Ship / Done (step buttons)**: via: components/issue-detail/IssueDetail.tsx:316; call: openAgentConversation(agentId): Conversation tab on that step's agent; confirm: none; feedback: The tab changes.
- **Checks chip**: via: components/issue-detail/IssueDetail.tsx:323; call: popover with the verification gates; confirm: none; feedback: Popover.
- **Pickup chip**: via: components/issue-detail/IssueDetail.tsx:324; call: popover with the pickup panel; confirm: none; feedback: Popover.
- **Open conversation (banner)**: via: components/issue-view/useNeedsYouActions.ts:26; call: selects the waiting agent's conversation; confirm: none; feedback: The tab changes; disabled with "The waiting session is still loading."
- **Recover agent (banner, stuck or stopped)**: via: components/issue-view/useNeedsYouActions.ts; call: POST /api/agents/:id/recover (through useSimpleActions, not the registry); confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Unpause agent (banner)**: via: components/issue-view/useNeedsYouActions.ts; call: POST /api/agents/:id/unpause (through useSimpleActions, not the registry); confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Unpause (paused bar, shown when no banner does)**: via: components/issue-detail/IssueDetailSections.tsx:137; call: POST /api/agents/:id/unpause; confirm: none; feedback: Toast "&lt;agent> unpaused — deacon resumes it on the next patrol"; failure: error toast.
- **Merge to main (banner)**: key: merge; via: components/issue-view/IssueBannerSlot.tsx; call: registry merge; confirm: dialog; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Start work agent**: via: components/issue-view/StartAgentCta.tsx:67; call: POST /api/agents {issueId, projectId, model?, harness?}; "Overrides" opens model and harness; confirm: none; feedback: Button reads "Starting…"; success: nothing said; failure: red text under the button; 409: recovery dialog.
- **Resume session · &lt;ID>**: via: components/issue-view/StartAgentCta.tsx:63; call: POST /api/agents/:id/resume; confirm: none; feedback: "Resuming…", then a toast with the outcome; failure: red text.
- **Cost breakdown**: via: components/issue-detail/IssueDrawerDetails.tsx:300; call: unfolds CostsTab; confirm: none; feedback: Unfolds.
- **Create PR**: via: components/issue-detail/IssueDrawerDetails.tsx:367; call: link to the forge's compare page; confirm: none; feedback: New tab.
- **Open conversation (Pipeline and Review rows)**: via: components/issue-detail/IssueDrawerDetails.tsx:174; call: openAgentConversation(agentId); confirm: none; feedback: The tab changes.
- **All activity / Open checks / Skills link**: via: components/issue-detail/IssueDrawerDetails.tsx:385; call: onOpenTab('activity' | 'checks' | 'skills'); confirm: none; feedback: The tab changes.
- **Pickup: Ready, Park, Blocks main (switches), Release / take back the release**: via: components/backlog/PickupPanel.tsx; call: POST /api/backlog/sequence/labels {issueId, ready|parked|blocksMain|released}; confirm: none; feedback: The switch moves at once; a refusal is not reported (response not checked).
- **Pickup: In order / First / Never**: via: components/backlog/PickupPanel.tsx:94; call: POST /api/backlog/sequence/gate {issueId, gate: auto|promote|vetoed}; confirm: none; feedback: Same: moves at once, a refusal is not reported.
- **Pickup: Plan automatically / Plan with me / Plan again**: via: components/backlog/PickupPanel.tsx:167; call: POST /api/issues/:id/start-planning {auto, autoStart:false}, without the plan dialog; confirm: none; feedback: Nothing on success or on failure: errors are swallowed (.catch(() => {})).
- **Pickup: Dismiss it / Park the issue (planner's objection)**: via: components/backlog/PickupPanel.tsx:209; call: POST /api/backlog/sequence/labels; confirm: none; feedback: Not reported.
- **Workspace: Open in picker, add a project**: via: components/issue-detail/IssueDetailSections.tsx:56; call: PanOpenInPicker; POST /api/issues/:id/members; confirm: none; feedback: Attach: toast "Attached …"; failure: inline "Attach failed: …".
- **Gather PRs from other projects**: via: components/issue-detail/IssueDrawerDetails.tsx:430; call: navigateToGatherPrs -> /workspace/ticket:&lt;ID>; confirm: none; feedback: Leaves this view for the ticket workspace page with the gather panel open.
- **Close issue drawer**: via: components/drawer/IssueDrawer.tsx:139; call: closeIssue(): the URL goes back to the page under it; confirm: none; feedback: The panel closes.

### Issue tab in project (`stage-issue-tab`)

- Code: components/Stage/cockpit/IssueMissionControl.tsx (through components/Stage/IssueOverview.tsx)
- Address: /command-deck/&lt;project>/&lt;ID>?tab=&lt;tab>
- A click on the issue: title: nothing (this is the issue); how: plain h1 in components/issue-view/IssueTitleRow.tsx:51; other: "Tracker" opens the tracker. "Show plan and tasks" and "Open planning session" in Actions open the drawer over this tab (components/IssueActionMenu/useIssueActions.ts:470, :476).
- **Actions menu (registry)**: key: *; via: components/issue-view/IssueNextStep.tsx:58; call: IssueActionMenu mode=next-step; endpoints in lib/issueActions.ts; confirm: merge: dialog; closeOut, resetIssue, destroyWorkspace, cancel: typed; plan, tell, open, restartAgent: own dialog; the rest none; feedback: Per key (useIssueActions.ts onSuccess/onError): silent on success for most keys; toasts only for requestReview ("&lt;ID>: review requested"), pause (warning only), unpause, resumeSession, runOnDeft/backToOverdeck ("Switching &lt;ID> to …") and addToOrderBook ("&lt;ID> added to the order book"). Failure: alert dialog with the server text; 409 with a resumable session: Resume / Start fresh dialog.
- **Plan…**: key: plan; via: components/issue-view/issueNextSteps.ts:33; call: opens PlanDialog -> POST /api/issues/:id/start-planning {startDocker,workspaceLocation,shadowMode,model,harness,effort,auto,autoStart}; confirm: dialog; feedback: The dialog streams the setup steps, then shows the planner's terminal; a refusal shows its error step.
- **Start work**: key: startAgent; via: components/issue-view/issueNextSteps.ts:26; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: Success: nothing said. Failure: alert dialog. 409 with a resumable session: recovery dialog.
- **Accept plan**: key: donePlanning; via: components/issue-view/issueNextSteps.ts:34; call: POST /api/issues/:id/complete-planning; confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Release for pickup**: via: components/issue-view/IssueNextStep.tsx:46; call: POST /api/backlog/sequence/labels {issueId, released:true}; confirm: none; feedback: Nothing in either case: the response status is never checked (usePickupState.ts toggleLabel).
- **Open pull request**: key: viewPr; via: components/IssueActionMenu/useIssueActions.ts:457; call: window.open(PR url); confirm: none; feedback: A new browser tab.
- **Resume**: key: resumeSession; via: components/issue-view/issueNextSteps.ts:40; call: POST /api/agents/:agentId/resume; confirm: none; feedback: Toast with the real outcome (toastResumeOutcome); failure: alert dialog.
- **Restart agent…**: key: restartAgent; via: components/issue-view/issueNextSteps.ts:40; call: POST /api/agents/:agentId/restart; confirm: dialog; feedback: The dialog asks: keep its memory or a fresh session. Then silent; failure: alert.
- **Merge to main**: key: merge; via: components/issue-view/issueNextSteps.ts:42; call: POST /api/issues/:id/merge; confirm: dialog; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Close out**: key: closeOut; via: components/issue-view/issueNextSteps.ts:44; call: POST /api/issues/:id/close-out; confirm: typed; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Reopen**: key: reopen; via: components/issue-view/IssueNextStep.tsx:43; call: POST /api/issues/:id/reopen; confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Plan / Work / Review / Test / Ship / Done (step buttons)**: via: components/issue-detail/IssueDetail.tsx:316; call: openAgentConversation(agentId): Conversation tab on that step's agent; confirm: none; feedback: The tab changes.
- **Checks chip**: via: components/issue-detail/IssueDetail.tsx:323; call: popover with the verification gates; confirm: none; feedback: Popover.
- **Pickup chip**: via: components/issue-detail/IssueDetail.tsx:324; call: popover with the pickup panel; confirm: none; feedback: Popover.
- **Open conversation (banner)**: via: components/issue-view/useNeedsYouActions.ts:26; call: selects the waiting agent's conversation; confirm: none; feedback: The tab changes; disabled with "The waiting session is still loading."
- **Recover agent (banner, stuck or stopped)**: via: components/issue-view/useNeedsYouActions.ts; call: POST /api/agents/:id/recover (through useSimpleActions, not the registry); confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Unpause agent (banner)**: via: components/issue-view/useNeedsYouActions.ts; call: POST /api/agents/:id/unpause (through useSimpleActions, not the registry); confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Unpause (paused bar, shown when no banner does)**: via: components/issue-detail/IssueDetailSections.tsx:137; call: POST /api/agents/:id/unpause; confirm: none; feedback: Toast "&lt;agent> unpaused — deacon resumes it on the next patrol"; failure: error toast.
- **Merge to main (banner)**: key: merge; via: components/issue-view/IssueBannerSlot.tsx; call: registry merge; confirm: dialog; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Start work agent**: via: components/issue-view/StartAgentCta.tsx:67; call: POST /api/agents {issueId, projectId, model?, harness?}; "Overrides" opens model and harness; confirm: none; feedback: Button reads "Starting…"; success: nothing said; failure: red text under the button; 409: recovery dialog.
- **Resume session · &lt;ID>**: via: components/issue-view/StartAgentCta.tsx:63; call: POST /api/agents/:id/resume; confirm: none; feedback: "Resuming…", then a toast with the outcome; failure: red text.
- **Cost breakdown**: via: components/issue-detail/IssueDrawerDetails.tsx:300; call: unfolds CostsTab; confirm: none; feedback: Unfolds.
- **Create PR**: via: components/issue-detail/IssueDrawerDetails.tsx:367; call: link to the forge's compare page; confirm: none; feedback: New tab.
- **Open conversation (Pipeline and Review rows)**: via: components/issue-detail/IssueDrawerDetails.tsx:174; call: openAgentConversation(agentId); confirm: none; feedback: The tab changes.
- **All activity / Open checks / Skills link**: via: components/issue-detail/IssueDrawerDetails.tsx:385; call: onOpenTab('activity' | 'checks' | 'skills'); confirm: none; feedback: The tab changes.
- **Pickup: Ready, Park, Blocks main (switches), Release / take back the release**: via: components/backlog/PickupPanel.tsx; call: POST /api/backlog/sequence/labels {issueId, ready|parked|blocksMain|released}; confirm: none; feedback: The switch moves at once; a refusal is not reported (response not checked).
- **Pickup: In order / First / Never**: via: components/backlog/PickupPanel.tsx:94; call: POST /api/backlog/sequence/gate {issueId, gate: auto|promote|vetoed}; confirm: none; feedback: Same: moves at once, a refusal is not reported.
- **Pickup: Plan automatically / Plan with me / Plan again**: via: components/backlog/PickupPanel.tsx:167; call: POST /api/issues/:id/start-planning {auto, autoStart:false}, without the plan dialog; confirm: none; feedback: Nothing on success or on failure: errors are swallowed (.catch(() => {})).
- **Pickup: Dismiss it / Park the issue (planner's objection)**: via: components/backlog/PickupPanel.tsx:209; call: POST /api/backlog/sequence/labels; confirm: none; feedback: Not reported.
- **Workspace: Open in picker, add a project**: via: components/issue-detail/IssueDetailSections.tsx:56; call: PanOpenInPicker; POST /api/issues/:id/members; confirm: none; feedback: Attach: toast "Attached …"; failure: inline "Attach failed: …".
- **Gather PRs from other projects**: via: components/issue-detail/IssueDrawerDetails.tsx:430; call: navigateToGatherPrs -> /workspace/ticket:&lt;ID>; confirm: none; feedback: Leaves this view for the ticket workspace page with the gather panel open.
- **Launch box**: via: components/Stage/IssueOverview.tsx:113; call: dispatchLauncherIntent: new conversation for the issue, terminal, or web page; confirm: none; feedback: The new tab opens; failure: error text under the box.
- **Claude Code, Codex, more (Agents)**: via: components/Stage/HomePane/AgentDock.tsx:39; call: starts a conversation about the issue, not a pipeline work agent; confirm: none; feedback: The conversation tab opens.
- **Quick tools: Terminal, Files, Browser, arch map, Commits, Plan, Docs**: via: components/Stage/HomePane/ActionDock.tsx:41; call: api.openPane(…) or openDock; confirm: none; feedback: A tab opens; arch map can toast "Couldn't find this issue's project".
- **Conversation timeline row**: via: components/Stage/IssueOverview.tsx:130; call: api.openOrFocusAgentPane; confirm: none; feedback: The conversation's tab opens.

### Issue in own window (`issue-own-window`)

- Code: components/Stage/paneWindows/PaneWindowDeckBody.tsx (IssueBody)
- Address: /popout/pane?deck=&lt;project>&pane=&lt;paneId>&spec=…
- A click on the issue: title: nothing (this is the issue); how: same heading as the Stage tab; other: Links to other dashboard pages open in the dashboard window (components/Stage/paneWindows/pathForwarder.ts:11), as do Plan… and the plan viewer.
- **Actions menu (registry)**: key: *; via: components/issue-view/IssueNextStep.tsx:58; call: IssueActionMenu mode=next-step; endpoints in lib/issueActions.ts; confirm: merge: dialog; closeOut, resetIssue, destroyWorkspace, cancel: typed; plan, tell, open, restartAgent: own dialog; the rest none; feedback: Per key (useIssueActions.ts onSuccess/onError): silent on success for most keys; toasts only for requestReview ("&lt;ID>: review requested"), pause (warning only), unpause, resumeSession, runOnDeft/backToOverdeck ("Switching &lt;ID> to …") and addToOrderBook ("&lt;ID> added to the order book"). Failure: alert dialog with the server text; 409 with a resumable session: Resume / Start fresh dialog.
- **Plan…**: key: plan; via: components/issue-view/issueNextSteps.ts:33; call: opens PlanDialog -> POST /api/issues/:id/start-planning {startDocker,workspaceLocation,shadowMode,model,harness,effort,auto,autoStart}; confirm: dialog; feedback: The dialog streams the setup steps, then shows the planner's terminal; a refusal shows its error step.
- **Start work**: key: startAgent; via: components/issue-view/issueNextSteps.ts:26; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: Success: nothing said. Failure: alert dialog. 409 with a resumable session: recovery dialog.
- **Accept plan**: key: donePlanning; via: components/issue-view/issueNextSteps.ts:34; call: POST /api/issues/:id/complete-planning; confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Release for pickup**: via: components/issue-view/IssueNextStep.tsx:46; call: POST /api/backlog/sequence/labels {issueId, released:true}; confirm: none; feedback: Nothing in either case: the response status is never checked (usePickupState.ts toggleLabel).
- **Open pull request**: key: viewPr; via: components/IssueActionMenu/useIssueActions.ts:457; call: window.open(PR url); confirm: none; feedback: A new browser tab.
- **Resume**: key: resumeSession; via: components/issue-view/issueNextSteps.ts:40; call: POST /api/agents/:agentId/resume; confirm: none; feedback: Toast with the real outcome (toastResumeOutcome); failure: alert dialog.
- **Restart agent…**: key: restartAgent; via: components/issue-view/issueNextSteps.ts:40; call: POST /api/agents/:agentId/restart; confirm: dialog; feedback: The dialog asks: keep its memory or a fresh session. Then silent; failure: alert.
- **Merge to main**: key: merge; via: components/issue-view/issueNextSteps.ts:42; call: POST /api/issues/:id/merge; confirm: dialog; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Close out**: key: closeOut; via: components/issue-view/issueNextSteps.ts:44; call: POST /api/issues/:id/close-out; confirm: typed; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Reopen**: key: reopen; via: components/issue-view/IssueNextStep.tsx:43; call: POST /api/issues/:id/reopen; confirm: none; feedback: Success: nothing said, the data is only read again (refreshDashboardState). Failure: alert dialog with the server's error text. A 409 with a resumable session opens the Resume / Start fresh dialog.
- **Return to dashboard**: via: App/StandalonePaneRoute.tsx; call: returnToDashboard(); confirm: none; feedback: The window closes and the tab is back; with unsaved text it stays and says so.

### Ticket page across repositories (`ticket-workspace-page`)

- Code: components/workspace/TicketWorkspacePage.tsx
- Address: /workspace/&lt;workspace id>; /workspace/ticket:&lt;KEY> (also for a ticket without a workspace; opens with the gather panel)
- A click on the issue: title: nothing (plain heading and plain id); how: components/workspace/TicketWorkspacePage.tsx:226; other: "Part of &lt;EPIC>" opens the epic page (:220). "Open in &lt;tracker>" opens the tracker. "Terminal and plan" opens ?view=tools. No link to the drawer or the Stage tab.
- **Workspaces**: via: components/workspace/TicketWorkspacePage.tsx:207; call: opens the All workspaces page; confirm: none; feedback: Page changes.
- **Terminal and plan**: via: components/workspace/WorkspaceRoute.tsx:106; call: /workspace/&lt;id>?view=tools; confirm: none; feedback: The other view; missing when the ticket has no workspace.
- **Open in &lt;tracker>**: via: components/workspace/TicketWorkspacePage.tsx:232; call: external link; confirm: none; feedback: New tab.
- **Gather PRs by key**: via: components/workspace/TicketWorkspacePage.tsx:257; call: in-page panel: GET /api/tickets/:key/work, then POST /api/issues/:id/members intent adopt (a check first, then the real one); confirm: dialog; feedback: "Attach these PRs to &lt;ID>?" inside the panel, then toast "Attached …"; failure: red text.
- **Add repository**: via: components/workspace/TicketWorkspacePage.tsx:260; call: POST /api/issues/:id/members; confirm: none; feedback: Toast "Attached …"; failure: "Attach failed: …".
- **Merge on GitHub / GitLab, View checks, Open PR**: via: components/workspace/TicketWorkspacePage.tsx:85; call: external links; Overdeck merges nothing here; confirm: none; feedback: New tab.
- **&lt;n> files changed**: via: components/workspace/TicketRepositoryTable.tsx; call: unfolds the diff in the row; confirm: none; feedback: Unfolds.
- **Full review**: via: components/workspace/TicketRepositoryTable.tsx; call: link to the branch review page; confirm: none; feedback: New tab.
- **Link a conversation**: via: components/workspace/TicketConversationsPanel.tsx; call: linkConversationToIssue(name, id); confirm: none; feedback: Toast "Linked to &lt;ID>"; failure: in the panel.
- **Conversation row**: via: components/workspace/TicketConversationsPanel.tsx; call: openConversationRoute(name); a linked machine's row opens a read-only side panel; confirm: none; feedback: Page or side panel.

### Ticket's terminal and plan (`workspace-tools-view`)

- Code: components/workspace/WorkspaceView.tsx
- Address: /workspace/&lt;workspace id>?view=tools
- A click on the issue: title: nothing (plain text); how: components/workspace/WorkspaceView.tsx:288; other: "← Back" returns to the ticket page. "Timelapse" opens a tab in the project.
- **Sync main**: via: components/workspace/WorkspaceActionBand.tsx; call: POST /api/issues/:id/sync-main; confirm: none; feedback: "Pulling…"; success: the counts are read again; failure: red text.
- **Refresh / Incoming (&lt;n>)**: via: components/workspace/WorkspaceActionBand.tsx; call: reads git again / unfolds the commits; confirm: none; feedback: Counts change.
- **Run / Restart / Stop**: via: components/workspace/WorkspaceActionBand.tsx; call: POST /api/workspace-registry/:id/run; DELETE /api/terminals/:name; confirm: none; feedback: The run terminal appears; "Already running — showing the live session."; failure: text.
- **Edit / Save (run command)**: via: components/workspace/WorkspaceActionBand.tsx; call: PUT /api/workspace-registry/:id/run-command; confirm: none; feedback: The field closes; failure: text.
- **Files / Editor**: via: components/workspace/WorkspaceActionBand.tsx; call: POST /api/workspace-registry/:id/open {target}; confirm: none; feedback: Opens on the desktop; failure: red text.
- **Timelapse**: via: components/workspace/WorkspaceView.tsx:295; call: openTimelapsePane + openInDeck; confirm: none; feedback: A project tab opens.
- **All conversations / This workspace**: via: components/workspace/WorkspaceView.tsx:413; call: switches the list; confirm: none; feedback: The list changes.

### Epic page (`epic-page`)

- Code: components/epics/EpicPage.tsx
- Address: /epics/&lt;KEY> (any ticket key is accepted)
- A click on the issue: title: Epic title: nothing. A ticket row opens its ticket workspace page (never the drawer or the Stage tab); the tracker when no project here owns it; how: useOpenEpicTicket, components/epics/useEpic.ts:68; other: PR links and "Merge" open the forge. A conversation opens the conversation.
- **Open next: Merge on &lt;forge> / Open conversation / Open pull request / Open ticket / Open in &lt;tracker>**: via: components/epics/EpicNext.tsx; call: link, openConversationRoute or openTicket; confirm: none; feedback: The target opens.
- **Keep in Workspaces / Remove from Workspaces**: via: components/epics/EpicPage.tsx; call: POST or DELETE /api/epics/:key/items; confirm: none; feedback: Toast with Undo when removed; failure: error toast.
- **Open in &lt;tracker>**: via: components/epics/EpicPage.tsx; call: external link; confirm: none; feedback: New tab.
- **Attach pull request…**: via: components/epics/EpicAttach.tsx; call: POST /api/epics/:key/items (dry run for Look up, then real); confirm: dialog; feedback: Toast "Attached" with Undo; failure: text in the panel.
- **&lt;n> found, not confirmed: Confirm / Not this ticket**: via: components/epics/EpicFound.tsx; call: POST /api/epics/:key/answers; confirm: none; feedback: Toast with Undo.
- **Row menu: Mark as optional / needed, Replaced by another ticket…, &lt;PR> is not this ticket, Detach**: via: components/epics/EpicRowMenu.tsx; call: POST or DELETE /api/epics/:key/items, POST …/answers; confirm: none; feedback: Toast; failure: error toast.
- **waits for… : Add wait, It's deployed, Remove this wait**: via: components/epics/EpicWaits.tsx; call: POST /api/epics/:key/items, …/items/:id/deployed, DELETE; confirm: none; feedback: Toast with Undo.
- **Merge (row)**: via: components/epics/EpicWorkList.tsx; call: link to the forge; confirm: none; feedback: New tab.
- **Attach… (conversation) / Detach**: via: components/epics/EpicConversations.tsx; call: linkConversationToIssue(name, key | null); confirm: dialog; feedback: Toast with Undo.
- **Try again**: via: components/epics/EpicPage.tsx; call: GET /api/epics/:key?refresh=1; confirm: none; feedback: Reads again; failure: toast.

### Old status band (unused) (`unmounted-status-band`)

- Code: components/Stage/IssueStatusBand.tsx
- Address: none
- A click on the issue: title: not on screen; how: ; other:

### Old issue cockpit (unused) (`unmounted-cockpit-body`)

- Code: components/Stage/cockpit/IssueCockpitBody.tsx, OverviewTab.tsx, ShipTab.tsx, AgentActivityCards.tsx, TasksRail.tsx
- Address: none
- A click on the issue: title: not on screen; how: ; other:

### Compact issue detail (unused) (`unmounted-issue-detail-rail`)

- Code: components/issue-detail/IssueDetail.tsx (density="rail")
- Address: none
- A click on the issue: title: not on screen; how: ; other:

### Issue on linked machine (`linked-machine-issue`)

- Code: components/workspace/TicketConversationsPanel.tsx (PeekDrawer)
- Address: none
- A click on the issue: title: nothing; how: the row opens the panel (setPeek); other: "Open on &lt;machine>" opens the conversation's page
- **Open on &lt;machine>**: via: components/workspace/TicketConversationsPanel.tsx; call: openConversationRoute(name); confirm: none; feedback: The conversation page opens.

###  (`_openers`)

- Code: 
- Address: 
- A click on the issue: 

### Issues tab, left column (`left-issues-tab`)

- Code: src/dashboard/frontend/src/components/frame/IssuesSection.tsx (list: src/dashboard/frontend/src/components/CommandDeck/ProjectTree/ProjectNode.tsx; rows: FeatureItem.tsx)
- Address: none (left column of every deck page)
- A click on the issue: title: stage tab, and the row expands; how: see left-issue-row-collapsed; other: + opens the 'Start an issue' dialog; the header facts scroll to a row
- **+ (Start or create an issue)**: via: src/dashboard/frontend/src/components/frame/IssuesSection.tsx:68; call: openStartIssueDialog({projectKey}) -> opens the dialog 'Start an issue'; its button sends POST /api/agents {issueId}; confirm: none; feedback: see startPath

### Issue row, left column, closed (`left-issue-row-collapsed`)

- Code: src/dashboard/frontend/src/components/CommandDeck/ProjectTree/FeatureItem.tsx
- Address: none
- A click on the issue: title: stage tab (/command-deck/&lt;project>/&lt;issue>) AND the row expands; how: handleRowClick src/dashboard/frontend/src/components/CommandDeck/ProjectTree/FeatureItem.tsx:711 -> handleSelectFeature src/dashboard/frontend/src/components/frame/deck/useIssueSessionActions.ts:89 -> openIssueTabIn :49; other: caret expands only; right-click opens the registry menu; order-book chip opens /orders; hover 350 ms shows IssuePeek
- **Actions menu (registry)**: key: *; via: src/dashboard/frontend/src/components/CommandDeck/ProjectTree/FeatureItem.tsx:432 (right-click); call: per registry definition (src/dashboard/frontend/src/lib/issueActions.ts:640-669); confirm: typed; feedback: destructive actions: typed confirmation; merge: dialog 'Merge to main'; toasts only for review requests, unpause, Deft switch and resume; start: nothing on success; failures: alert dialog
- **Open State Dir**: via: src/dashboard/frontend/src/components/frame/deck/useIssueSessionActions.ts:430; call: copies ~/.overdeck/agents/&lt;id>/ to the clipboard; opens nothing; confirm: none; feedback: nothing, neither on success nor on failure
- **View JSONL**: via: src/dashboard/frontend/src/components/frame/deck/useIssueSessionActions.ts:454; call: openIssueTabIn: opens the issue's Stage tab, not the JSONL; confirm: none; feedback: the tab opens

### Issue row, left column, open (`left-issue-row-expanded`)

- Code: src/dashboard/frontend/src/components/CommandDeck/ProjectTree/FeatureItem.tsx
- Address: none
- A click on the issue: title: row: stage tab; ⛶ button: drawer; agent row: agent tab in the Stage; conversation row: /conv/&lt;id>; how: ⛶ 'Expand issue full screen' -> store openIssue src/dashboard/frontend/src/components/CommandDeck/ProjectTree/FeatureItem.tsx:750; other: xBRIEF, tasks and PRD icons open their viewers (openXbriefViewer / openTasksViewer / openPrdViewer)
- **▶ Start · &lt;ID> / ▶ Resume · &lt;ID>**: via: src/dashboard/frontend/src/components/CommandDeck/ProjectTree/FeatureItem.tsx:787; call: POST /api/agents {issueId, projectId}, or POST /api/agents/:agentId/resume {}; confirm: none; feedback: start: nothing on success; resume: toast '&lt;agentId>: session reopened with its memory intact'; failure: red text under the chip
- **Merge**: via: src/dashboard/frontend/src/components/CommandDeck/ProjectTree/FeatureItem.tsx:835 (MergeButton) (own button; same endpoint as registry key merge); call: POST /api/issues/:id/merge; confirm: dialog; feedback: success: silent refresh; failure: alert 'Failed to merge: …'
- **start app / app ↗**: via: FeatureAppLink in FeatureItem.tsx; call: POST /api/workspaces/:id/wake; confirm: none; feedback: toasts 'Started …' / '&lt;ID> app is already running' / the error
- **Cleanup (closed issues)**: via: ResourceCluster; call: POST /api/issues/:id/cleanup-workspace; confirm: dialog; feedback: window.confirm; no toast on success, error toast on failure
- **Expand issue full screen**: via: src/dashboard/frontend/src/components/CommandDeck/ProjectTree/FeatureItem.tsx:750; call: store openIssue(id) -> drawer; confirm: none; feedback:
- **agent row menu: Pause, Resume, Resume session, Stop, Restart + model, Deep Wipe, Skills…, Open State Dir, View JSONL, View Terminal**: via: src/dashboard/frontend/src/components/frame/deck/useIssueSessionActions.ts:477; call: DELETE /api/agents/:id (Stop); POST /api/agents/:id/suspend | resume | unpause; restart: resume, then stop + resume, then POST /api/agents {issueId, model, harness}; confirm: dialog; feedback: Stop: no success toast; the others toast; Deep Wipe and a model change ask first
- **UAT group: open UAT, logs, rebuild, restart, start, stop, reap**: via: src/dashboard/frontend/src/components/CommandDeck/ProjectTree/uat-action-handlers.ts:81; call: GET /api/workspaces/:id/stack-logs; POST /api/workspaces/:id/rebuild-stack, /stack/restart, /stack/start, /stack/stop, /reap; confirm: dialog; feedback: toasts; only 'reap' asks (window.confirm)

### Work, Board (`work-board`)

- Code: src/dashboard/frontend/src/components/KanbanBoard.tsx
- Address: /work/board?project=&lt;key>&q=&lt;text> (old: /work, /board)
- A click on the issue: title: drawer (over the board, ?issue=&lt;ID>); how: onOpenIssue -> store openIssue, src/dashboard/frontend/src/App/factory-work.tsx:183, src/dashboard/frontend/src/App.tsx:636; other: Enter opens the focused card, j/k move; Rally feature ids open the tracker
- **Cycle: Current / All / Backlog / Canceled; Include closed-out**: via: KanbanFilterBar; call: view switch, no request; confirm: none; feedback:
- **refresh**: via: KanbanFilterBar; call: POST /api/trackers/refresh; confirm: none; feedback: nothing
- **Close Out (selected cards)**: via: src/dashboard/frontend/src/components/KanbanBoard.tsx:210; call: POST /api/issues/bulk-close-out; confirm: none; feedback: progress window 'Closing Out Issues...' then 'Bulk Close Out Complete' with Pending, Running, Done, Failed, Skipped; a warning dialog only when a selected issue has an active agent
- **Plan / See Plan, Tasks, xBRIEF (Rally features)**: via: FeatureCard; call: PlanDialog, TasksDialog, xBRIEF viewer; confirm: none; feedback: the dialog opens

### Board card (`board-card`)

- Code: src/dashboard/frontend/src/components/KanbanBoard/cards/KanbanCards.tsx
- Address: none
- A click on the issue: title: drawer (whole card); how: onOpenIssue -> store openIssue (ColumnContent.tsx); other: the id is plain text; the cost opens CostBreakdownModal; right-click opens the registry menu; hover shows IssuePeek
- **Actions menu (registry)**: key: *; via: src/dashboard/frontend/src/components/KanbanBoard/cards/KanbanCards.tsx:859 (strip + right-click); call: per registry definition (src/dashboard/frontend/src/lib/issueActions.ts:640-669); confirm: typed; feedback: destructive actions: typed confirmation; merge: dialog 'Merge to main'; toasts only for review requests, unpause, Deft switch and resume; start: nothing on success; failures: alert dialog
- **▶ Start · &lt;ID> / ▶ Resume · &lt;ID>**: via: src/dashboard/frontend/src/components/KanbanBoard/cards/KanbanCards.tsx:732; call: POST /api/agents {issueId, projectId} or POST /api/agents/:agentId/resume; confirm: none; feedback: start: nothing; resume: toast; failure: red text
- **Review changes**: via: src/dashboard/frontend/src/components/KanbanBoard/cards/KanbanCards.tsx:577; call: openIssue(id,'files') -> drawer, Changes tab; confirm: none; feedback: the drawer opens

### Needs-you strip on Board (`work-board-needs-you-strip`)

- Code: src/dashboard/frontend/src/components/KanbanBoard/NeedsYouStrip.tsx
- Address: none
- A click on the issue: title: drawer (title and 'Open'); an item without an issue row opens its own target (item.open()); how: onOpen src/dashboard/frontend/src/components/KanbanBoard/NeedsYouStrip.tsx:83 and :140; other:
- **Answer**: via: src/dashboard/frontend/src/components/KanbanBoard/NeedsYouStrip.tsx:103; call: POST /api/agents/:id/answer-question {answers:[text]} or POST /api/conversations/:name/message; confirm: none; feedback: success: the card disappears, no message; failure: alert dialog
- **Start work**: via: src/dashboard/frontend/src/components/KanbanBoard/NeedsYouStrip.tsx:115; call: POST /api/agents {issueId}; confirm: none; feedback: success: nothing is said
- **Tell the agent to fix them**: via: src/dashboard/frontend/src/components/KanbanBoard/NeedsYouStrip.tsx:124; call: POST /api/agents/:id/tell with a fixed text; confirm: none; feedback: success: nothing; failure: alert dialog
- **Get it unstuck**: via: src/dashboard/frontend/src/components/KanbanBoard/NeedsYouStrip.tsx:133; call: POST /api/agents/:id/recover; confirm: none; feedback: success: nothing; failure: alert dialog
- **Approve / Send / Read the plan**: via: src/dashboard/frontend/src/components/needsYou/DecisionAnswer.tsx; call: POST /api/agents/:id/plan-action or /api/conversations/:name/plan-action (approve-manual | reject-feedback), src/dashboard/frontend/src/lib/planAction.ts:18; confirm: none; feedback: failure: toast 'Plan action failed: …'

### Board rows, other views (`board-list-rows`)

- Code: src/dashboard/frontend/src/components/KanbanBoard/cards/KanbanCards.tsx (ListIssueRow), src/dashboard/frontend/src/components/KanbanBoard/BacklogRollup.tsx, src/dashboard/frontend/src/components/KanbanBoard/CanceledListView.tsx
- Address: none (Cycle: All, Backlog, Canceled; and the Backlog rollup)
- A click on the issue: title: drawer; how: onSelectIssue src/dashboard/frontend/src/components/KanbanBoard/cards/KanbanCards.tsx:334 (BacklogRollup.tsx:77 onOpenIssue); other: eye 'View details' = the same drawer; a link opens the tracker
- **Plan issue / Re-plan issue**: via: src/dashboard/frontend/src/components/KanbanBoard/cards/KanbanCards.tsx:424; call: opens PlanDialog; its buttons send POST /api/issues/:id/start-planning (PlanDialog); confirm: none; feedback: the dialog shows the progress

### Board dialogs (`board-dialogs`)

- Code: components/KanbanBoard/dialogs, src/dashboard/frontend/src/components/BulkAgentWarningDialog.tsx, src/dashboard/frontend/src/components/PlanDialog.tsx
- Address: none
- A click on the issue: title: nothing; how: ; other:
- **Plan with me / Plan automatically**: via: src/dashboard/frontend/src/components/PlanDialog.tsx:873; call: opens PlanDialog; its buttons send POST /api/issues/:id/start-planning; confirm: none; feedback: steps in the dialog; errors in the dialog
- **Proceed (Skip Issues with Agents)**: via: src/dashboard/frontend/src/components/KanbanBoard.tsx:279; call: POST /api/issues/bulk-close-out; confirm: dialog; feedback: progress window

### Work, List (`work-list`)

- Code: src/dashboard/frontend/src/components/Pipeline/PipelineView.tsx
- Address: /work/list?project=&q=&phase=&blocked=&noPr=&sort= (old: /pipeline)
- A click on the issue: title: drawer (over the list); how: onOpen -> store openIssue src/dashboard/frontend/src/components/Pipeline/PipelineView.tsx:643; other: j/k and Enter; see work-list-row
- **▶ Start agent**: via: src/dashboard/frontend/src/components/Pipeline/PipelineView.tsx:535; call: onSearchOpen: opens the search palette, starts nothing; confirm: none; feedback: the palette opens
- **phase pills, Sort, Blocked, No PR**: via: src/dashboard/frontend/src/components/Pipeline/PipelineView.tsx:556; call: filter in the address, no request; confirm: none; feedback:

### Row of Work, List (`work-list-row`)

- Code: src/dashboard/frontend/src/components/primitives/IssueRow.tsx (variant pipeline), used by PipelineIssueRow in src/dashboard/frontend/src/components/Pipeline/PipelineView.tsx
- Address: none
- A click on the issue: title: row: drawer; id: tracker in a new tab; how: row src/dashboard/frontend/src/components/primitives/IssueRow.tsx:132 -> openIssue src/dashboard/frontend/src/components/Pipeline/PipelineView.tsx:643; id link src/dashboard/frontend/src/components/primitives/IssueRow.tsx:169; other: right-click opens the registry menu; hover opens the peek
- **Actions menu (registry)**: key: *; via: src/dashboard/frontend/src/components/Pipeline/PipelineView.tsx (IssueActionMenu overflow-only, on hover); call: per registry definition (src/dashboard/frontend/src/lib/issueActions.ts:640-669); confirm: typed; feedback: destructive actions: typed confirmation; merge: dialog 'Merge to main'; start: nothing on success; failures: alert dialog; toasts only for review requests, unpause, Deft switch and resume
- **auto / hold / default (badge)**: via: src/dashboard/frontend/src/components/AutoMergeToggle.tsx:170; call: POST /api/merge-train/policy/:issueId {policy}; confirm: none; feedback: success: the badge changes at once; failure: it goes back and only the tooltip says why

### Work, Loop (`work-loop`)

Gone with PAN-8037; the list below is how it was. Where each function went: "Loop" above.

- Code: src/dashboard/frontend/src/components/loop/LoopPage.tsx, LoopIssuesColumn.tsx, LoopQueueColumn.tsx, LoopPrsColumn.tsx
- Address: /work/loop?project=&q= (old: /loop)
- A click on the issue: title: drawer, but the address becomes /issues/&lt;ID> (in simple mode: the simple issue page on Home); how: navigateToIssue src/dashboard/frontend/src/components/AgentPillPopoverRow.tsx:22, passed at src/dashboard/frontend/src/components/loop/LoopPage.tsx:245 and :272 -> applyIssueRoute src/dashboard/frontend/src/App.tsx:322 -> openIssueFromRoute; other: Queue rows: the id is not clickable; '#n' is not a link; 'Answer' and 'PR' jump to the other column
- **Start (S)**: via: src/dashboard/frontend/src/components/loop/LoopIssuesColumn.tsx:82; call: POST /api/agents {issueId} with a plan, else POST /api/issues/:id/start-planning {auto:true, autoStart:true}; confirm: none; feedback: toast 'Starting work on &lt;ID>.' or 'Planning &lt;ID>; work starts by itself when the plan is done.'; all other Start buttons are off meanwhile
- **Answer →**: via: src/dashboard/frontend/src/components/loop/LoopIssuesColumn.tsx:77; call: selects the item in the Queue; confirm: none; feedback:
- **PR**: via: src/dashboard/frontend/src/components/loop/LoopIssuesColumn.tsx:79; call: selects the item in PRs; confirm: none; feedback:
- **Merge**: via: src/dashboard/frontend/src/components/loop/LoopPrsColumn.tsx:126 (own button; same endpoint as registry key merge); call: POST /api/issues/:id/merge; confirm: dialog; feedback: success: silent refresh; failure: alert dialog
- **Approve (A), Reply (R), number keys, Send**: via: src/dashboard/frontend/src/components/needsYou/DecisionAnswer.tsx; call: POST /api/agents/:id/answer-question, /api/conversations/:id/codex-approval | pi-ask-answer | message (src/dashboard/frontend/src/lib/pendingInputAnswer.ts:51-76); plans: …/plan-action (src/dashboard/frontend/src/lib/planAction.ts:18); confirm: none; feedback: failure: toast; success: the row disappears

### Backlog page, list (`backlog-page`)

- Code: src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx
- Address: /backlog?project=&lt;key> (the open issue is not in the address)
- A click on the issue: title: selects the side panel (not the drawer); how: open() src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:177; other: see backlog-row
- **Update changed / Rank every issue again / Rank the backlog**: via: src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:315; call: POST /api/backlog/sequence/regenerate {pass}; confirm: none; feedback: a line 'Ranking the backlog. n of m issues read'; failure: 'Nothing changed: …'
- **Delete the ranking…**: via: src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:198; call: POST /api/backlog/sequence/clear; confirm: dialog; feedback: no success message; failure: line 'Nothing changed: …'
- **Edit code areas…**: via: src/dashboard/frontend/src/components/backlog/page/CodeAreasDialog.tsx; call: POST /api/backlog/sequence/zones; confirm: none; feedback: toasts with Undo on some edits; delete asks first
- **Refresh**: via: src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:325; call: reads again; confirm: none; feedback:

### Row of the Backlog table (`backlog-row`)

- Code: src/dashboard/frontend/src/components/backlog/list/IssueRow.tsx
- Address: none
- A click on the issue: title: on /backlog: side panel; the same row on Project Home: drawer (src/dashboard/frontend/src/components/Stage/ProjectHome.tsx:306); how: onOpen src/dashboard/frontend/src/components/backlog/list/IssueRow.tsx:99 -> src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:286 and :255; other: right-click and ⋯ open the menu; the conversation link opens the conversation
- **Actions menu (registry)**: key: *; via: src/dashboard/frontend/src/components/backlog/BacklogRowContextMenu.tsx (right-click and ⋯); call: per registry definition (src/dashboard/frontend/src/lib/issueActions.ts:640-669); confirm: typed; feedback: destructive actions: typed confirmation; merge: dialog 'Merge to main'; start: nothing on success; failures: alert dialog; toasts only for review requests, unpause, Deft switch and resume
- **Start (group Not released)**: via: src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:192; call: openStartIssueDialog({query: id}) -> opens the dialog 'Start an issue'; its button sends POST /api/agents {issueId}; confirm: none; feedback: dialog, then toast 'Started &lt;ID>'
- **Plan… (group Needs a plan)**: via: src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:193; call: opens PlanDialog; its buttons send POST /api/issues/:id/start-planning; confirm: none; feedback: PlanDialog
- **Unpark**: via: src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:194; call: POST /api/backlog/sequence/labels {parked:false}; confirm: none; feedback: toast '&lt;ID> is no longer parked'; failure: toast 'Could not change &lt;ID>: …'
- **Decide**: via: src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:195; call: onIssueAction(id,'modal') -> drawer; confirm: none; feedback: the drawer opens
- **Pickup: Release, start in its turn / Park / Unpark (menu)**: via: src/dashboard/frontend/src/components/backlog/list/BacklogPickupMenuItems.tsx:62; call: POST /api/backlog/sequence/labels; confirm: none; feedback: toasts

### Backlog forecast and map (`backlog-forecast-map`)

- Code: src/dashboard/frontend/src/components/backlog/BacklogForecast.tsx; src/dashboard/frontend/src/components/backlog/page/BacklogFocusMap.tsx
- Address: none (view switch on /backlog, not in the address)
- A click on the issue: title: selects the side panel; how: onSelectIssue src/dashboard/frontend/src/components/backlog/BacklogForecast.tsx:84 -> src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:371; map src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:217; other: 'Guess' opens the dependent issue in the panel
- **Show it / Show them**: via: src/dashboard/frontend/src/components/backlog/BacklogForecast.tsx:117; call: jumps to the group Not released; confirm: none; feedback:

### Backlog side panel (`backlog-side-panel`)

- Code: src/dashboard/frontend/src/components/backlog/page/BacklogIssuePanel.tsx
- Address: none
- A click on the issue: title: 'Open issue' (or 'Decide'): drawer; how: onOpenIssue(id,'modal') src/dashboard/frontend/src/components/backlog/page/BacklogIssuePanel.tsx:243 -> src/dashboard/frontend/src/App.tsx:539; other: fold: 'Open in its project' = Stage tab, 'Open in the tracker' = tracker; ids inside select another issue in this panel, with a back arrow
- **Actions (registry, inline)**: key: *; via: src/dashboard/frontend/src/components/backlog/BacklogIssueActions.tsx; call: per registry; confirm: typed; feedback: as the registry menu
- **Release, start in its turn**: via: src/dashboard/frontend/src/components/backlog/page/BacklogIssuePanel.tsx:235; call: POST /api/backlog/sequence/labels {issueId, ready:true, released:true}; confirm: none; feedback: toast
- **Start now…**: via: src/dashboard/frontend/src/components/backlog/page/BacklogIssuePanel.tsx:237; call: opens the dialog 'Start an issue'; its button sends POST /api/agents {issueId}; confirm: none; feedback: dialog, then toast 'Started &lt;ID>'
- **Plan…**: via: src/dashboard/frontend/src/components/backlog/page/BacklogIssuePanel.tsx:239; call: opens PlanDialog; its buttons send POST /api/issues/:id/start-planning; confirm: none; feedback: PlanDialog
- **Close issue… (only 'could be closed')**: via: src/dashboard/frontend/src/components/backlog/page/BacklogIssuePanel.tsx:225; call: POST /api/issues/:id/close; confirm: dialog; feedback: toast '&lt;ID> closed' / '&lt;ID> was not closed: HTTP n'
- **Unpark**: via: src/dashboard/frontend/src/components/backlog/page/BacklogIssuePanel.tsx:241; call: POST /api/backlog/sequence/labels; confirm: none; feedback: toast
- **Not needed, Confirm, Dismiss, Add an issue that must land first…**: via: src/dashboard/frontend/src/components/backlog/page/BacklogIssuePanel.tsx:90; call: POST /api/backlog/sequence/dependency; confirm: none; feedback: toast, sometimes with Undo; refusal: 'Nothing changed: …'
- **Remove, Confirm, Dismiss, Add a code area…**: via: src/dashboard/frontend/src/components/backlog/page/BacklogIssuePanel.tsx:153; call: POST /api/backlog/sequence/zone-membership; confirm: none; feedback: toast, often with Undo
- **Parallel lane / One at a time**: via: src/dashboard/frontend/src/components/backlog/page/BacklogIssuePanel.tsx:210; call: POST /api/orders/:book/items {item:{issue,lane}}; confirm: none; feedback: toast '&lt;ID> added to order book &lt;name>.'
- **Ready, Release / Recall, Park, Blocks main**: via: src/dashboard/frontend/src/components/backlog/PickupPanel.tsx:126; call: POST /api/backlog/sequence/labels; confirm: none; feedback: nothing; a refused write is not reported, the switch goes back at the next read
- **Its turn: In order / First / Never**: via: src/dashboard/frontend/src/components/backlog/PickupPanel.tsx:237; call: POST /api/backlog/sequence/gate; confirm: none; feedback: nothing; a refused write is not reported
- **Plan automatically / Plan with me / Plan again**: via: src/dashboard/frontend/src/components/backlog/PickupPanel.tsx:167; call: POST /api/issues/:id/start-planning {auto, autoStart:false}; confirm: none; feedback: nothing at all, not even on failure
- **Read the objection / Dismiss it / Park the issue**: via: src/dashboard/frontend/src/components/backlog/PickupPanel.tsx:205; call: tracker link; labels; confirm: none; feedback: nothing

### Awaiting merge (`awaiting-merge-page`)

- Code: src/dashboard/frontend/src/components/AwaitingMergePage.tsx
- Address: /awaiting-merge
- A click on the issue: title: id: tracker in a new tab; title: nothing; how: &lt;a href=trackerUrl target=_blank> src/dashboard/frontend/src/components/AwaitingMergePage.tsx:270, :496, :710; other: 'View PR ↗' opens the pull request; 'UAT' opens the app. Nothing on the page opens the issue inside Overdeck
- **Merge**: via: src/dashboard/frontend/src/components/AwaitingMergePage.tsx:341 (own button; same endpoint as registry key merge); call: POST /api/issues/:id/merge; confirm: none; feedback: toast 'Merge started for &lt;ID>' / 'Merge failed for &lt;ID>' + reason
- **UAT / Rebuild to UAT**: via: src/dashboard/frontend/src/components/AwaitingMergePage.tsx:311; call: link, or POST /api/workspaces/:id/rebuild-stack; confirm: none; feedback: toast 'Rebuilding stack for &lt;ID>' / 'Stack rebuild failed for &lt;ID>'
- **Auto / Hold**: via: src/dashboard/frontend/src/components/AwaitingMergePage.tsx:339; call: POST /api/merge-train/policy/:issueId; confirm: none; feedback: changes at once; failure goes back, reason in the tooltip only
- **Force Approve**: via: src/dashboard/frontend/src/components/AwaitingMergePage.tsx:747; call: POST /api/issues/:id/forge-approve; confirm: dialog; feedback: toast 'Approved &lt;ID>' / 'Approve failed for &lt;ID>'
- **Force Merge**: via: src/dashboard/frontend/src/components/AwaitingMergePage.tsx:759; call: POST /api/issues/:id/forge-merge; confirm: dialog; feedback: toast 'Force merge started for &lt;ID>' / 'Force merge failed for &lt;ID>'
- **What to test / Expected changes**: via: src/dashboard/frontend/src/components/AwaitingMergePage.tsx:374; call: GET /api/workspaces/:id/uat-context; confirm: none; feedback: 'Loading UAT context…'

### Merge policy list (`merge-policy-roster`)

- Code: src/dashboard/frontend/src/components/merge-train/MergePolicySection.tsx
- Address: none
- A click on the issue: title: nothing: the id looks like a link and does nothing; how: onNavigateIssue?.() src/dashboard/frontend/src/components/merge-train/MergePolicySection.tsx:34, mounted without the prop at src/dashboard/frontend/src/components/AwaitingMergePage.tsx:93; other:
- **Auto / Hold**: via: src/dashboard/frontend/src/components/AutoMergeToggle.tsx:170; call: POST /api/merge-train/policy/:issueId {policy}; confirm: none; feedback: changes at once; failure goes back, reason in the tooltip only

### Merge train (`merge-train`)

- Code: src/dashboard/frontend/src/components/merge-train/train/MergeTrain.tsx, ProjectTrainCard.tsx, MergeTrainLine.tsx; src/dashboard/frontend/src/components/merge-train/MergeTrainSection.tsx
- Address: none
- A click on the issue: title: see merge-train-rows; the project name opens the project; how: onOpenProject src/dashboard/frontend/src/components/merge-train/train/ProjectTrainCard.tsx:151; other:
- **Merge train On / Off (all projects)**: via: src/dashboard/frontend/src/components/merge-train/MergeTrainSection.tsx:35; call: POST /api/merge-train/config {merge_train_enabled}; confirm: none; feedback: switch moves; failure: it goes back and nothing is said
- **Train (per project)**: via: src/dashboard/frontend/src/components/merge-train/train/ProjectTrainCard.tsx:167; call: POST /api/projects/:key/merge-train {value}; confirm: none; feedback: failure: toast
- **Retry batch assembly**: via: src/dashboard/frontend/src/components/merge-train/train/ProjectTrainCard.tsx:197; call: POST /api/merge-train/assemble {project}; confirm: dialog; feedback: toast 'Rebuilt the batch' or 'Retry: …'

### Merge train rows (`merge-train-rows`)

- Code: src/dashboard/frontend/src/components/merge-train/train/TrainCarRow.tsx, src/dashboard/frontend/src/components/merge-train/train/StrikeLane.tsx, src/dashboard/frontend/src/components/merge-train/train/BatchCard.tsx
- Address: none
- A click on the issue: title: opens and closes the row in place; how: src/dashboard/frontend/src/components/merge-train/train/TrainCarRow.tsx:130; 'Open issue' in the opened row src/dashboard/frontend/src/components/merge-train/train/TrainCarRow.tsx:164; other: 'Open issue' goes to the drawer on the Flywheel (openIssue) and via /issues/&lt;ID> on Project Home; on Awaiting merge the link is not drawn. Batch member chip: a small menu, or the issue
- **Merge (queue row)**: via: src/dashboard/frontend/src/components/merge-train/train/TrainCarRow.tsx:114; call: POST /api/merge-train/merge-next {n:1, project, issueId}; confirm: dialog; feedback: toast 'Merged &lt;ID> to main', '&lt;ID>: &lt;reason>' or '&lt;ID> did not merge: …'
- **Cancel**: via: src/dashboard/frontend/src/components/merge-train/train/TrainCarRow.tsx:102; call: DELETE /api/merge-train/auto-merge/:id; confirm: none; feedback: toast 'Cancelled the merge of &lt;ID>'
- **Retry**: via: src/dashboard/frontend/src/components/merge-train/train/TrainCarRow.tsx:108; call: POST /api/issues/:id/merge; confirm: dialog; feedback: toast 'Retrying the merge of &lt;ID>'
- **Schedule again**: via: src/dashboard/frontend/src/components/merge-train/train/AutoMergeCancelledLine.tsx; call: POST /api/merge-train/auto-merge/schedule; confirm: none; feedback: toast
- **Merge / Retry (strike)**: via: src/dashboard/frontend/src/components/merge-train/train/StrikeLane.tsx:109; call: POST /api/merge-train/strikes/:id/merge; confirm: dialog; feedback: toast 'Merging strike &lt;ID>'; Retry (:114) asks nothing
- **Merge batch (n) to main**: via: src/dashboard/frontend/src/components/merge-train/train/BatchCard.tsx:336; call: POST /api/merge-train/generations/:name/promote; confirm: dialog; feedback: inline question; toast 'Merged n features to main (…)'; failure: toast and text; unhealthy stack: 'Merge anyway…' needs a reason
- **Start & open / Open UAT / Restart UAT stack**: via: src/dashboard/frontend/src/components/merge-train/train/BatchCard.tsx:211; call: POST /api/merge-train/generations/:name/stack; confirm: dialog; feedback: opens the app in a new tab
- **Rebuild**: via: src/dashboard/frontend/src/components/merge-train/train/BatchCard.tsx:341; call: POST /api/merge-train/assemble; confirm: dialog; feedback: toast
- **Ship version**: via: src/dashboard/frontend/src/components/merge-train/train/BatchCard.tsx:346; call: POST /api/merge-train/generations/:name/ship; confirm: dialog; feedback: toast
- **Merge alone…**: via: src/dashboard/frontend/src/components/merge-train/train/BatchCard.tsx:302; call: POST /api/merge-train/merge-next; confirm: dialog; feedback: toast

### Hover card (`issue-peek`)

- Code: src/dashboard/frontend/src/components/issue-detail/IssuePeek.tsx
- Address: none
- A click on the issue: title: nothing on the card itself; the row under it opens its own target; how: the footer text 'click open' is not a button (IssuePeek.tsx:100); other: 'pop into dock' = useConvoDock.add; Esc closes
- **pop into dock**: via: src/dashboard/frontend/src/components/issue-detail/IssuePeek.tsx:104; call: src/dashboard/frontend/src/lib/convoDock.ts add(): local storage only; confirm: none; feedback: on a Stage page the dock opens on Live; on Board and List nothing visible happens

### Live tab of the dock (`live-dock`)

- Code: src/dashboard/frontend/src/components/dock/ConversationDock.tsx (shell: src/dashboard/frontend/src/components/dock/WorkDock.tsx, tab: LiveTab.tsx)
- Address: none
- A click on the issue: title: nothing: id and title are plain text; how: src/dashboard/frontend/src/components/dock/ConversationDock.tsx:59; other: X removes the issue from the dock
- **X (Close &lt;ID>)**: via: src/dashboard/frontend/src/components/dock/ConversationDock.tsx:63; call: local storage only; confirm: none; feedback: the panel goes away

### Row in an order book (`order-book-row`)

- Code: src/dashboard/frontend/src/components/orders/IssueRow.tsx
- Address: /orders?book=&lt;id> (row itself: none)
- A click on the issue: title: drawer; Ctrl, Shift or middle click on the id: tracker; how: openFromLink src/dashboard/frontend/src/components/orders/IssueRow.tsx:75; other:
- **Run one at a time / Run in parallel**: via: src/dashboard/frontend/src/components/orders/IssueRow.tsx:130; call: swap the lane; confirm: none; feedback:
- **Options**: via: src/dashboard/frontend/src/components/orders/IssueRow.tsx:138; call: prerequisites, re-check, plan at start; confirm: none; feedback:
- **Remove**: via: src/dashboard/frontend/src/components/orders/IssueRow.tsx:147; call: remove from the book; confirm: none; feedback:

### Home, Simple mode (`home-simple`)

- Code: src/dashboard/frontend/src/components/simple/SimpleHomePage.tsx
- Address: / (ui mode Simple)
- A click on the issue: title: simple page; how: openSimpleIssue + syncSimpleIssueUrl, components/simple/SimpleHomePage.tsx:57-60 (address becomes /issues/ID, no drawer); other: Buttons that leave: 'See the changes' opens the pull request in a new tab.
- **(sections)**: via: components/simple/SimpleHomePage.tsx:99-102; call: see home-simple-ready-row, home-simple-working-row, home-simple-finished-row, home-needs-you-row; confirm: none; feedback:

### Ready when you are row (`home-simple-ready-row`)

- Code: src/dashboard/frontend/src/components/simple/SimpleReadySection.tsx
- Address: / (Simple), section 'Ready when you are'
- A click on the issue: title: simple page; how: openSimpleIssue + syncSimpleIssueUrl, components/simple/SimpleHomePage.tsx:57-60 (address becomes /issues/ID, no drawer); other: Buttons that leave: 'See the changes' opens the pull request in a new tab.
- **See the changes**: via: components/simple/SimpleReadySection.tsx:59; call: window.open(pull request URL, new tab); shown only when a PR URL is known; confirm: none; feedback: opens GitHub
- **Merge to main**: via: components/simple/SimpleReadySection.tsx:61; call: POST /api/issues/:id/merge; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Start work**: via: components/simple/SimpleReadySection.tsx:79; call: POST /api/agents {issueId}; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Start planning**: via: components/simple/SimpleReadySection.tsx:101; call: POST /api/issues/:id/start-planning, no body; confirm: none; feedback: Success: nothing. Refusal before the stream (400/409): alert. Failure during setup: nothing at all, see oddities.

### Working now row (`home-simple-working-row`)

- Code: src/dashboard/frontend/src/components/simple/SimpleWorkingSection.tsx
- Address: / (Simple), section 'Working now'
- A click on the issue: title: simple page; how: openSimpleIssue + syncSimpleIssueUrl, components/simple/SimpleHomePage.tsx:57-60 (address becomes /issues/ID, no drawer); other: Buttons that leave: 'See the changes' opens the pull request in a new tab.
- **Watch**: via: components/simple/SimpleWorkingSection.tsx:50; call: opens the same simple page as the title; confirm: none; feedback:
- **Get it unstuck**: via: components/simple/SimpleWorkingSection.tsx:71; call: POST /api/agents/:id/recover; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Tell it to fix them**: via: components/simple/SimpleWorkingSection.tsx:75; call: POST /api/agents/:id/tell with a fixed sentence 'Please address the review findings and get this back to green.'; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Resume**: via: components/simple/SimpleWorkingSection.tsx:98; call: POST /api/agents/:id/unpause {}; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).

### Finished this week row (`home-simple-finished-row`)

- Code: src/dashboard/frontend/src/components/simple/SimpleFinishedSection.tsx
- Address: / (Simple), section 'Finished this week'
- A click on the issue: title: simple page; how: openSimpleIssue + syncSimpleIssueUrl, components/simple/SimpleHomePage.tsx:57-60 (address becomes /issues/ID, no drawer); other: Buttons that leave: 'See the changes' opens the pull request in a new tab.

### Question card (simple page) (`home-simple-question-card`)

- Code: src/dashboard/frontend/src/components/simple/SimpleQuestionCard.tsx
- Address: /issues/ID (Simple mode)
- A click on the issue: title: nothing; how: card on the page of the issue itself; other:
- **Send answer**: via: components/simple/SimpleIssuePage.tsx:179; call: POST /api/agents/:id/answer-question {answers:[text]}; confirm: none; feedback: The card changes to its 'sent' state in place. Failure: alert.

### Home, Advanced mode (`home-advanced`)

- Code: src/dashboard/frontend/src/pages/HomePage.tsx
- Address: / (ui mode Advanced)
- A click on the issue: title: drawer; how: navigateToIssue, components/AgentPillPopoverRow.tsx:22 -> /issues/:id route: the drawer in Advanced mode, the simple page in Simple mode, the drawer in both modes when the link carries ?agent= (App/routes.ts:88-90, App.tsx applyIssueRoute); other: 'Diff' = /issues/ID?tab=files, 'Terminal' = /issues/ID?tab=terminal&agent=…; conversation rows open /conv/&lt;name>.
- **(sections)**: via: pages/HomePage.tsx; call: see home-advanced-ready-row, home-advanced-working-row, home-advanced-finished-row, home-needs-you-row; confirm: none; feedback:

### Ready for a go-ahead row (`home-advanced-ready-row`)

- Code: src/dashboard/frontend/src/components/home/advanced/AdvancedReadySection.tsx
- Address: / (Advanced), section 'Ready for a go-ahead'
- A click on the issue: title: drawer; how: navigateToIssue, components/AgentPillPopoverRow.tsx:22 -> /issues/:id route: the drawer in Advanced mode, the simple page in Simple mode, the drawer in both modes when the link carries ?agent= (App/routes.ts:88-90, App.tsx applyIssueRoute); other: 'Diff' = /issues/ID?tab=files, 'Terminal' = /issues/ID?tab=terminal&agent=…; conversation rows open /conv/&lt;name>.
- **Diff**: via: components/home/advanced/AdvancedReadySection.tsx:48; call: /issues/ID?tab=files (drawer, Changes); confirm: none; feedback:
- **Merge**: via: components/home/advanced/AdvancedReadySection.tsx:49; call: POST /api/issues/:id/merge; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Start work**: via: components/home/advanced/AdvancedReadySection.tsx:67; call: POST /api/agents {issueId}; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Start planning**: via: components/home/advanced/AdvancedReadySection.tsx:84; call: POST /api/issues/:id/start-planning, no body; confirm: none; feedback: as on Simple Home: a failure inside the stream is not shown

### Working now row, Advanced (`home-advanced-working-row`)

- Code: src/dashboard/frontend/src/components/home/advanced/AdvancedWorkingSection.tsx
- Address: / (Advanced), section 'Working now'
- A click on the issue: title: drawer; how: navigateToIssue (components/home/advanced/AdvancedWorkingSection.tsx:115-117) -> /issues/:id route: the drawer in Advanced mode, the simple page in Simple mode, the drawer in both modes when the link carries ?agent= (App/routes.ts:88-90, App.tsx applyIssueRoute); other: conversation rows open /conv/&lt;name>; 'Terminal' opens /issues/ID?tab=terminal&agent=…
- **Terminal**: via: components/home/advanced/AdvancedWorkingSection.tsx:132, :160; call: /issues/ID?tab=terminal&agent=&lt;agent>; confirm: none; feedback:
- **Open**: via: components/home/advanced/AdvancedWorkingSection.tsx:133; call: conversation /conv/&lt;name>; confirm: none; feedback:
- **Recover**: via: components/home/advanced/AdvancedWorkingSection.tsx:100; call: POST /api/agents/:id/recover; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Tell it to fix them**: via: components/home/advanced/AdvancedWorkingSection.tsx:102; call: POST /api/agents/:id/tell, fixed sentence; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Resume**: via: components/home/advanced/AdvancedWorkingSection.tsx:183; call: POST /api/agents/:id/unpause {}; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).

### Finished this week, Advanced (`home-advanced-finished-row`)

- Code: src/dashboard/frontend/src/components/home/advanced/AdvancedFinishedSection.tsx
- Address: / (Advanced), section 'Finished this week'
- A click on the issue: title: drawer; how: navigateToIssue, components/home/advanced/AdvancedFinishedSection.tsx:23 -> /issues/:id route: the drawer in Advanced mode, the simple page in Simple mode, the drawer in both modes when the link carries ?agent= (App/routes.ts:88-90, App.tsx applyIssueRoute); other:

### Project home (`project-home`)

- Code: src/dashboard/frontend/src/components/Stage/ProjectHome.tsx
- Address: /command-deck/&lt;project> (permanent Home tab of the project's deck); also inside a separate pane window
- A click on the issue: title: drawer; how: rows: openIssue (components/Stage/ProjectHome.tsx:173, :306) -> the issue drawer over the current page (?issue=ID is added to the current address); other: Needs-you and message box: /issues/:id route: the drawer in Advanced mode, the simple page in Simple mode, the drawer in both modes when the link carries ?agent= (App/routes.ts:88-90, App.tsx applyIssueRoute); an agent's commit in Recent changes: the issue's Stage tab in the deck when the issue is in the project tree, else the /issues route (components/Stage/HomePane/RecentChanges.tsx:91); in a pane window the open is forwarded to the main window.
- **New conversation**: via: components/Stage/ProjectHome.tsx:212-240; call: opens the message box HomeMessageBox; confirm: none; feedback:
- **Start an issue**: via: components/Stage/ProjectHome.tsx:221; call: opens the Start an issue dialog; confirm: none; feedback:
- **Actions menu (registry)**: key: *; via: components/CommandDeck/PipelineSection.tsx:152; call: components/backlog/BacklogRowContextMenu.tsx; confirm: none; feedback:

### Issue in work row (`pipeline-lane-row`)

- Code: src/dashboard/frontend/src/components/CommandDeck/PipelineSection.tsx
- Address: /command-deck/&lt;project>, Pipeline card
- A click on the issue: title: drawer; how: onOpenIssue -> store.openIssue (components/backlog/list/IssueRow.tsx:99; components/Stage/ProjectHome.tsx:306); other: right click or ⋯ = registry menu
- **Actions menu (registry)**: key: *; via: components/CommandDeck/PipelineSection.tsx:152; call: components/backlog/BacklogRowContextMenu.tsx; confirm: none; feedback:

### Backlog row on project home (`project-backlog-row`)

- Code: src/dashboard/frontend/src/components/backlog/list/IssueRow.tsx
- Address: /command-deck/&lt;project>, Pipeline card below the lanes
- A click on the issue: title: drawer; how: store.openIssue (components/CommandDeck/ProjectOverview.tsx:211, components/Stage/ProjectHome.tsx:306); other: buttons below; right click or ⋯ = Pickup items + registry menu
- **Start**: via: components/CommandDeck/ProjectOverview.tsx:208; call: opens the Start an issue dialog with the id filled in; starts nothing yet; confirm: dialog; feedback: see start-issue-dialog
- **Plan…**: via: components/CommandDeck/ProjectOverview.tsx:209; call: openIssuePlanDialog -> the plan window (components/Stage/HomePane/startIssue.ts:56); confirm: dialog; feedback: see plan-window
- **Unpark**: via: components/CommandDeck/ProjectOverview.tsx:210; call: POST /api/backlog/sequence/labels {issueId, parked:false}; confirm: none; feedback: Toast 'ID is no longer parked' / 'Could not change ID: HTTP n'
- **Decide**: via: components/CommandDeck/ProjectOverview.tsx:211; call: opens the drawer; confirm: none; feedback:
- **Release, start in its turn | Park | Unpark (menu 'Pickup')**: via: components/backlog/list/BacklogPickupMenuItems.tsx:28-62; call: POST /api/backlog/sequence/labels; confirm: none; feedback: toast on success and failure
- **Actions menu (registry)**: key: *; via: components/backlog/BacklogRowContextMenu.tsx; call: registry actions, dialogs from its own IssueActionDialogHost (:21); confirm: none; feedback:

### Start an issue dialog (`start-issue-dialog`)

- Code: src/dashboard/frontend/src/components/Stage/HomePane/StartIssueDialog.tsx
- Address: none
- A click on the issue: title: selects panel; how: choosing an option fills the field; an option that already runs opens navigateToIssue (components/Stage/HomePane/StartIssueDialog.tsx:171) -> /issues/:id route: the drawer in Advanced mode, the simple page in Simple mode, the drawer in both modes when the link carries ?agent= (App/routes.ts:88-90, App.tsx applyIssueRoute); other: Enter on a chosen option submits
- **Start ID**: via: components/Stage/HomePane/StartIssueDialog.tsx:145-170 (components/Stage/HomePane/startIssue.ts:29); call: POST /api/agents {issueId}; confirm: none; feedback: Toast 'Started ID' + toasts with start warnings; error text stands in the dialog; 409 opens the recovery dialog
- **Start anyway**: via: components/Stage/HomePane/StartIssueDialog.tsx:253; call: POST /api/agents {issueId, guardrailAcknowledged:true}; confirm: dialog; feedback: as above; the warnings are listed first
- **Plan ID…**: via: components/Stage/HomePane/StartIssueDialog.tsx:183; call: opens the plan window; confirm: none; feedback:
- **Open ID**: via: components/Stage/HomePane/StartIssueDialog.tsx:171; call: navigateToIssue; confirm: none; feedback:
- **Create new issue**: via: components/Stage/HomePane/StartIssueDialog.tsx:196-212; call: creates the issue in the tracker, then plans it or fills it in; confirm: none; feedback: Toast 'Created ID'

### Message box issue suggestions (`project-home-message-box`)

- Code: src/dashboard/frontend/src/components/Stage/HomePane/HomeMessageBox.tsx
- Address: /command-deck/&lt;project>, box 'New conversation'
- A click on the issue: title: simple page | drawer; how: 'open' -> navigateToIssue (components/Stage/HomePane/HomeMessageBox.tsx:139) -> /issues/:id route: the drawer in Advanced mode, the simple page in Simple mode, the drawer in both modes when the link carries ?agent= (App/routes.ts:88-90, App.tsx applyIssueRoute); other: 'Start…' -> Start an issue dialog (:135), 'Plan…' -> plan window (:140)
- **Start…**: via: components/Stage/HomePane/HomeMessageBox.tsx:135; call: openStartIssueDialog; confirm: dialog; feedback: see start-issue-dialog
- **Plan…**: via: components/Stage/HomePane/HomeMessageBox.tsx:140; call: openIssuePlanDialog; confirm: dialog; feedback: see plan-window
- **Open**: via: components/Stage/HomePane/HomeMessageBox.tsx:139; call: navigateToIssue; confirm: none; feedback:

### Recent changes row (`project-home-recent-changes`)

- Code: src/dashboard/frontend/src/components/Stage/HomePane/RecentChanges.tsx
- Address: /command-deck/&lt;project>, card 'Recent changes'
- A click on the issue: title: stage tab; how: onSelectFeature when the issue is in the project tree, else navigateToIssue (components/Stage/HomePane/RecentChanges.tsx:91); other: conversation commits open the conversation pane

### Flywheel page (`flywheel-page`)

- Code: src/dashboard/frontend/src/pages/FlywheelPage.tsx
- Address: /flywheel
- A click on the issue: title: drawer; how: onNavigateIssue = store.openIssue (App/AppRoutes.tsx:281, App.tsx:636, lib/store.ts:271) -> the issue drawer over the current page (?issue=ID is added to the current address), in Simple mode too; other:
- **Auto-pickup | Require UAT | Merge train (switches)**: via: pages/FlywheelPage.tsx:212-233; call: merge-train config mutation (lib/flywheelApi useMergeTrainConfigMutation); confirm: none; feedback: failure: red line under the header; success: the switch moves
- **Start | Start fresh | Resume | Pause | Report | Stop | Abort**: via: components/flywheel/FlywheelConversationPane.tsx:240-273; call: POST /api/flywheel/&lt;action>; confirm: dialog; feedback: Stop, Abort and Start fresh ask first (components/flywheel/FlywheelConversationPane.tsx:185-204); these control the loop, not an issue
- **Pop out**: via: components/flywheel/FlywheelConversationPane.tsx:278; call: window /popout/flywheel-conversation; confirm: none; feedback:

### Flywheel lane card (`flywheel-lane-card`)

- Code: src/dashboard/frontend/src/components/flywheel/FlywheelLaneBoard.tsx
- Address: /flywheel, tab Status
- A click on the issue: title: drawer; how: whole card -> onNavigateIssue = store.openIssue (components/flywheel/FlywheelLaneBoard.tsx:100); other: no modifier click, the PR number is plain text

### Shipped today card and line (`flywheel-shipped`)

- Code: src/dashboard/frontend/src/components/flywheel/FlywheelShippedToday.tsx
- Address: /flywheel, tab Status
- A click on the issue: title: tracker; how: card and id link to the PULL REQUEST on GitHub in a new tab (components/flywheel/FlywheelLaneBoard.tsx ShippedCard; components/flywheel/FlywheelShippedToday.tsx:27); other: without a PR address nothing is clickable; the id in 'deployed … for ID' is plain text

### Order book on Flywheel (`flywheel-order-book-card`)

- Code: src/dashboard/frontend/src/components/flywheel/FlywheelOrderBookCard.tsx
- Address: /flywheel, card 'Order book · &lt;name>'
- A click on the issue: title: drawer; how: store.openIssue (components/orders/BookIssueList.tsx:67, :190); other: 'Open in Order books' reloads the page at /orders?project=…&book=… (plain link)
- **Open in Order books**: via: components/flywheel/FlywheelOrderBookCard.tsx:39; call: link /orders?…; confirm: none; feedback:

### Order books page (`order-books-page`)

- Code: src/dashboard/frontend/src/pages/OrderBookPage.tsx
- Address: /orders?project=&lt;key>&book=&lt;id>
- A click on the issue: title: drawer; how: store.openIssue (components/orders/BookIssueList.tsx:190) -> the issue drawer over the current page (?issue=ID is added to the current address); other: ids in the notices ('N problems in this book') are plain text
- **Queue book | Move back to draft | Archive | Restore as draft**: via: components/orders/BookHeader.tsx:141-154, :229; call: PATCH /api/orders/:id {status}; confirm: none; feedback: success: the book changes in place; failure: red line under the header
- **Start Flywheel**: via: components/orders/BookHeader.tsx:116-132, :161; call: POST /api/orders/:id/start; confirm: none; feedback: warnings as toasts; failure red line; no success text
- **Pause pickup | Resume pickup**: via: components/orders/BookHeader.tsx:162; pages/OrderBookPage.tsx:350; call: PATCH settings.posture drain/open; confirm: dialog; feedback: pause asks for a reason in place; then a yellow notice
- **+ Add issues**: via: components/orders/BookHeader.tsx:140; call: opens the Add issues panel; confirm: none; feedback:
- **Remove (in a problem line)**: via: pages/OrderBookPage.tsx:327; call: DELETE /api/orders/:id/items/:issue; confirm: none; feedback: list changes; failure red line
- **Choose homes**: via: pages/OrderBookPage.tsx:333; components/orders/ChooseHomes.tsx; call: opens dialog, saves the home project of tickets; confirm: dialog; feedback: dialog closes when all are saved; a refused ticket stays with its reason

### Issue in an order book (`order-book-issue-row`)

- Code: src/dashboard/frontend/src/components/orders/IssueRow.tsx
- Address: /orders and the Flywheel page (read only)
- A click on the issue: title: drawer; how: onOpenIssue -> store.openIssue (components/orders/BookIssueList.tsx:190); id and title both; other: Ctrl/Cmd/Shift/Alt or middle click on the ID opens the tracker in a new tab (components/orders/IssueRow.tsx:75-79, :116)
- **Run one at a time | Run in parallel**: via: components/orders/IssueRow.tsx:132-134; call: PATCH /api/orders/:id/items/:issue {lane, order}; confirm: none; feedback: row moves; failure: red line in the page
- **Options … Save**: via: components/orders/IssueRow.tsx:89, :143; call: PATCH /api/orders/:id/items/:issue {prereqs, reVerify, planAtPickup}; confirm: none; feedback: block closes; on failure it stays open and the page shows the error
- **Remove**: via: components/orders/IssueRow.tsx:147; call: DELETE /api/orders/:id/items/:issue; confirm: none; feedback: row disappears, no undo

### Add issues panel (`order-book-add-issues`)

- Code: src/dashboard/frontend/src/components/orders/AddIssuesPanel.tsx
- Address: /orders, panel of one book
- A click on the issue: title: nothing; how: the title is plain text (components/orders/AddIssuesPanel.tsx:160); other: rows can be dragged into a lane
- **Add**: via: components/orders/AddIssuesPanel.tsx:97, :178; call: POST /api/orders/:id/items {item:{issue, lane}}; confirm: none; feedback: button shows 'Adding…', then the row says 'In this book'; failure: red line in the page; a ticket without a home opens Choose homes
- **Parallel | One at a time**: via: components/orders/AddIssuesPanel.tsx; call: local choice of the lane; confirm: none; feedback:

### Order book chip (`order-book-chip`)

- Code: src/dashboard/frontend/src/components/orders/OrderBookIssueChip.tsx
- Address: none (chip in the project tree)
- A click on the issue: title: order book page; how: plain link /orders?book=&lt;id>&project=&lt;key> (components/orders/OrderBookIssueChip.tsx:30); other:

### Top bar: Needs you (`needs-you-topbar`)

- Code: src/dashboard/frontend/src/components/flywheel/NeedsYouIndicator.tsx
- Address: none (menu under the top-bar button)
- A click on the issue: title: simple page | drawer | dialog; how: item.open() (lib/selectors/needsYou.ts:97-105): question, plan or permission of an agent -> /issues/ID (permission in a terminal: ?tab=terminal&agent=) or /conv/&lt;name>, then the question or plan dialog; Flywheel request -> /flywheel at its card; issue row -> /issues/ID; system row -> its page; components/flywheel/NeedsYouIndicator.tsx:141-144; other:
- **Retry start**: key: startAgent; via: components/activityFeed/RetryStartButton.tsx:8-13; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: Button reads 'Starting…'; success silent; 409 resumable: recovery dialog; else alert
- **Start agent**: key: startAgent; via: components/activityFeed/StartAgentButton.tsx:44-48; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: as Retry start
- **Start agent (row about feedback)**: via: components/activityFeed/StartAgentButton.tsx:32-42; call: opens the New conversation dialog in the issue's workspace with a prepared message; confirm: dialog; feedback: Toast 'The workspace of ID was not found, so no agent can start on this feedback.' when it is missing
- **Plan…**: key: plan; via: components/activityFeed/StartAgentButton.tsx:44-48; call: sets activeDialog 'plan', which nothing here renders; confirm: dialog; feedback: nothing happens
- **Question 1 | Request 2 …**: via: components/needsYou/NeedsYouRowActions.tsx:50-54; call: openPendingInputSubject for each agent that waits; confirm: none; feedback:
- **Open Activity**: via: components/flywheel/NeedsYouIndicator.tsx:180-187; call: openActivityFeed: /activity?view=feed; confirm: none; feedback:

### Needs you row on Home (`home-needs-you-row`)

- Code: src/dashboard/frontend/src/components/home/sheet/NeedsYouRow.tsx
- Address: / section 'Needs you' (Simple and Advanced)
- A click on the issue: title: simple page | drawer; how: onOpenIssue: Simple -> simple page, Advanced -> /issues/ID drawer; without an issue state, or for a terminal permission: item.open() (components/home/sheet/NeedsYouRow.tsx:57-60); other: link button with the host name opens the target in a new tab
- **Allow once**: via: components/home/sheet/NeedsYouRow.tsx:79-83; call: POST /api/agents/:id/permissions/:request/respond {behavior:'allow'}; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Answer (or another label, see oddities)**: via: components/home/sheet/NeedsYouRow.tsx:99-124; call: POST /api/agents/:id/answer-question {answers:[text]}; conversation: POST /api/conversations/:name/message; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Start work**: via: components/home/sheet/NeedsYouRow.tsx:132; call: POST /api/agents {issueId}; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Get it unstuck (Simple) | Recover (Advanced)**: via: components/home/sheet/NeedsYouRow.tsx:141; call: POST /api/agents/:id/recover; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Tell it to fix them**: via: components/home/sheet/NeedsYouRow.tsx:149; call: POST /api/agents/:id/tell, fixed sentence; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Open**: via: components/home/sheet/NeedsYouRow.tsx:170; call: same as the title; confirm: none; feedback:
- **Retry start**: key: startAgent; via: components/activityFeed/RetryStartButton.tsx:8-13; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: Button reads 'Starting…'; success silent; 409 resumable: recovery dialog; else alert
- **Start agent**: key: startAgent; via: components/activityFeed/StartAgentButton.tsx:44-48; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: as Retry start
- **Start agent (row about feedback)**: via: components/activityFeed/StartAgentButton.tsx:32-42; call: opens the New conversation dialog in the issue's workspace with a prepared message; confirm: dialog; feedback: Toast 'The workspace of ID was not found, so no agent can start on this feedback.' when it is missing
- **Plan…**: key: plan; via: components/activityFeed/StartAgentButton.tsx:44-48; call: sets activeDialog 'plan', which nothing here renders; confirm: dialog; feedback: nothing happens
- **Question 1 | Request 2 …**: via: components/needsYou/NeedsYouRowActions.tsx:50-54; call: openPendingInputSubject for each agent that waits; confirm: none; feedback:

### Question card with choices (`agent-question-card`)

- Code: src/dashboard/frontend/src/components/needsYou/AgentQuestionCard.tsx
- Address: none (card inside other places; as a dialog from the top bar)
- A click on the issue: title: nothing; how: the card has no link to an issue; the title only folds the card; other:
- **&lt;choice>**: via: components/needsYou/AgentQuestionCard.tsx:98-108; call: POST /api/questions/:id/answer (lib/agentQuestions.ts:45); confirm: none; feedback: card changes to 'Sent' in place; careful choices need a second click 'Confirm: X'; failure text in the card
- **Send (own answer)**: via: components/needsYou/AgentQuestionCard.tsx; call: same; confirm: none; feedback: same
- **Dismiss**: via: components/needsYou/AgentQuestionCard.tsx:56, :69; call: POST /api/questions/:id/dismiss; confirm: none; feedback: card disappears
- **Accept N recommendations**: via: components/needsYou/AgentQuestionCard.tsx:178-234; call: lists them, then 'Send N answers' posts one by one; confirm: dialog; feedback: what could not be sent stays with its reason and 'Try again'

### Agent question dialog (`ask-user-question-dialog`)

- Code: src/dashboard/frontend/src/components/AskUserQuestionDialog.tsx
- Address: none
- A click on the issue: title: nothing; how: the issue stands in the header as plain text (components/AskUserQuestionDialog.tsx:128); one cannot open it from here; other:
- **Send Answer**: via: components/AskUserQuestionDialog.tsx:222; call: POST /api/agents/:id/answer-question {answers, toolUseId} or POST /api/conversations/:name/message (lib/pendingInputAnswer.ts:8-57); confirm: none; feedback: Toast 'Answer delivered to X' / 'Failed to deliver answer: …' (App/hooks/usePendingInputDialogs.ts:340-347)
- **Minimize**: via: components/AskUserQuestionDialog.tsx:235-243; call: hides it in this browser; item moves to 'Closed without an answer' in Activity; confirm: none; feedback: nothing

### Tool permission dialog (`channel-permission-dialog`)

- Code: src/dashboard/frontend/src/components/ChannelPermissionDialog.tsx
- Address: none
- A click on the issue: title: nothing; how: issue id is plain text; other:
- **Allow**: via: components/ChannelPermissionDialog.tsx; call: POST /api/agents/:id/permissions/:request/respond (App/api.ts:124); confirm: none; feedback: Toast 'Allowed &lt;agent> to continue' / 'Permission response failed: …'
- **Deny**: via: components/ChannelPermissionDialog.tsx; call: same with deny; confirm: none; feedback: Toast 'Denied permission request for &lt;agent>'

### Needs you rows in Activity (`activity-needs-you-rows`)

- Code: src/dashboard/frontend/src/components/activityFeed/NeedsYouSection.tsx
- Address: /activity?view=feed (and the feed drawer of the right column)
- A click on the issue: title: selects panel (unfolds); how: the row unfolds in place to the issue's timeline (components/activityFeed/FeedRow.tsx); other: 'Open issue' = store.openIssue (components/activityFeed/NeedsYouSection.tsx:30-32) -> the issue drawer over the current page (?issue=ID is added to the current address); 'Open conversation' = navigateToDecisionSubject
- **Answer**: via: components/activityFeed/NeedsYouSection.tsx:81; call: question or plan: opens the dialog again; permission in a terminal: goes to the terminal; confirm: none; feedback:
- **Open conversation**: via: components/activityFeed/NeedsYouSection.tsx:84; call: /conv/&lt;name>; confirm: none; feedback:
- **Open issue**: via: components/activityFeed/NeedsYouSection.tsx:32; call: store.openIssue; confirm: none; feedback:
- **Open Flywheel**: via: components/activityFeed/NeedsYouSection.tsx:143; call: /flywheel at the card; confirm: none; feedback:
- **Retry start**: key: startAgent; via: components/activityFeed/RetryStartButton.tsx:8-13; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: Button reads 'Starting…'; success silent; 409 resumable: recovery dialog; else alert
- **Start agent**: key: startAgent; via: components/activityFeed/StartAgentButton.tsx:44-48; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: as Retry start
- **Start agent (row about feedback)**: via: components/activityFeed/StartAgentButton.tsx:32-42; call: opens the New conversation dialog in the issue's workspace with a prepared message; confirm: dialog; feedback: Toast 'The workspace of ID was not found, so no agent can start on this feedback.' when it is missing
- **Plan…**: key: plan; via: components/activityFeed/StartAgentButton.tsx:44-48; call: sets activeDialog 'plan', which nothing here renders; confirm: dialog; feedback: nothing happens
- **Question 1 | Request 2 …**: via: components/needsYou/NeedsYouRowActions.tsx:50-54; call: openPendingInputSubject for each agent that waits; confirm: none; feedback:

### Needs you on project home (`project-home-needs-you`)

- Code: src/dashboard/frontend/src/components/Stage/HomePane/HomeNeedsYou.tsx
- Address: /command-deck/&lt;project>, card 'Needs you'
- A click on the issue: title: nothing; how: title and id are plain text; only the button at the right acts; other: item.open() (lib/selectors/needsYou.ts:97-105): question, plan or permission of an agent -> /issues/ID (permission in a terminal: ?tab=terminal&agent=) or /conv/&lt;name>, then the question or plan dialog; Flywheel request -> /flywheel at its card; issue row -> /issues/ID; system row -> its page
- **Answer | Open | Open Flywheel | Decide**: via: components/Stage/HomePane/HomeNeedsYou.tsx:86; call: item.open(); confirm: none; feedback:
- **Link**: via: components/Stage/HomePane/HomeNeedsYou.tsx:81; call: target in a new tab; confirm: none; feedback:
- **Retry start**: key: startAgent; via: components/activityFeed/RetryStartButton.tsx:8-13; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: Button reads 'Starting…'; success silent; 409 resumable: recovery dialog; else alert
- **Start agent**: key: startAgent; via: components/activityFeed/StartAgentButton.tsx:44-48; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: as Retry start
- **Start agent (row about feedback)**: via: components/activityFeed/StartAgentButton.tsx:32-42; call: opens the New conversation dialog in the issue's workspace with a prepared message; confirm: dialog; feedback: Toast 'The workspace of ID was not found, so no agent can start on this feedback.' when it is missing
- **Plan…**: key: plan; via: components/activityFeed/StartAgentButton.tsx:44-48; call: sets activeDialog 'plan', which nothing here renders; confirm: dialog; feedback: nothing happens
- **Question 1 | Request 2 …**: via: components/needsYou/NeedsYouRowActions.tsx:50-54; call: openPendingInputSubject for each agent that waits; confirm: none; feedback:

### Flywheel request card (`flywheel-needs-you-card`)

- Code: src/dashboard/frontend/src/components/flywheel/FlywheelNeedsYouCards.tsx
- Address: /flywheel, tab Status, block 'Needs you · N'
- A click on the issue: title: message in the conversation at the right; how: card click -> onNeedsYouClick (pages/FlywheelPage.tsx:84-103); other: an issue id in the text and 'Open ID' open the drawer; a PR id and the target link open a new tab
- **Start ID, then 'Confirm start'**: via: components/flywheel/FlywheelNeedsYouCards.tsx:47-88; call: POST /api/agents {issueId}; confirm: none; feedback: Second click confirms; 'Starting…', then 'Start requested' for good; failure: red text
- **show message**: via: components/flywheel/FlywheelNeedsYouCards.tsx; call: jump in the conversation; confirm: none; feedback:
- **Open ID**: via: components/flywheel/FlywheelNeedsYouCards.tsx:103-115; call: store.openIssue; confirm: none; feedback:
- **test removal waiver control**: via: components/CommandDeck/SessionView/TestRemovalWaiverControl.tsx:48; call: POST /api/issues/:id/test-removal-waiver; confirm: none; feedback: see that control; not read further
- **Send (answer to the Flywheel)**: via: components/needsYou/FlywheelRequest.tsx; call: message to conv-flywheel; confirm: none; feedback: 'Sent, the Flywheel answers in its next look'

### Answer line for the Flywheel (`flywheel-request-answer`)

- Code: src/dashboard/frontend/src/components/needsYou/FlywheelRequest.tsx
- Address: none (part of other rows)
- A click on the issue: title: nothing; how: text only; other:
- **Send**: via: components/needsYou/FlywheelRequest.tsx; call: message to the conversation conv-flywheel (lib/needsYou/flywheelAnswers.ts); confirm: none; feedback: line changes to 'Sent, …'

### Inline answer on the Board (`needs-you-decision-answer`)

- Code: src/dashboard/frontend/src/components/needsYou/DecisionAnswer.tsx
- Address: none (inside the strip of /work/board)
- A click on the issue: title: drawer; how: Board card: id -> onOpenIssue (components/KanbanBoard/factory-answers.tsx:69); other:
- **&lt;choice> / Send**: via: components/needsYou/PendingQuestionForm.tsx; call: POST /api/agents/:id/answer-question {answers, toolUseId} or POST /api/conversations/:name/message (lib/pendingInputAnswer.ts:8-57); confirm: none; feedback: error text in the card
- **Approve**: via: components/needsYou/DecisionAnswer.tsx:117; call: POST /api/agents|conversations/:id/plan-action approve-manual (lib/planAction.ts:18); confirm: none; feedback: in place
- **Read the plan**: via: components/needsYou/DecisionAnswer.tsx:119; call: item.open(); confirm: none; feedback:
- **Or ask for changes**: via: components/needsYou/DecisionAnswer.tsx:135; call: plan-action reject-feedback; confirm: none; feedback:
- **Allow once**: via: components/needsYou/DecisionAnswer.tsx:184; call: permission respond allow; confirm: none; feedback:
- **Deny**: via: components/needsYou/DecisionAnswer.tsx:186; call: permission respond deny; confirm: none; feedback:
- **Open**: via: components/needsYou/DecisionAnswer.tsx:278; call: item.open(); confirm: none; feedback:
- **Retry start**: key: startAgent; via: components/activityFeed/RetryStartButton.tsx:8-13; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: Button reads 'Starting…'; success silent; 409 resumable: recovery dialog; else alert
- **Start agent**: key: startAgent; via: components/activityFeed/StartAgentButton.tsx:44-48; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: as Retry start
- **Start agent (row about feedback)**: via: components/activityFeed/StartAgentButton.tsx:32-42; call: opens the New conversation dialog in the issue's workspace with a prepared message; confirm: dialog; feedback: Toast 'The workspace of ID was not found, so no agent can start on this feedback.' when it is missing
- **Plan…**: key: plan; via: components/activityFeed/StartAgentButton.tsx:44-48; call: sets activeDialog 'plan', which nothing here renders; confirm: dialog; feedback: nothing happens
- **Question 1 | Request 2 …**: via: components/needsYou/NeedsYouRowActions.tsx:50-54; call: openPendingInputSubject for each agent that waits; confirm: none; feedback:

### Needs you strip on Board (`board-needs-you-strip`)

- Code: src/dashboard/frontend/src/components/KanbanBoard/NeedsYouStrip.tsx
- Address: /work/board, strip above the columns
- A click on the issue: title: drawer; how: onOpenIssue of the Board (components/KanbanBoard/NeedsYouStrip.tsx:83, :140); other:
- **Start work**: via: components/KanbanBoard/NeedsYouStrip.tsx:115; call: POST /api/agents {issueId}; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Tell the agent to fix them**: via: components/KanbanBoard/NeedsYouStrip.tsx:124; call: POST /api/agents/:id/tell, fixed sentence; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Get it unstuck**: via: components/KanbanBoard/NeedsYouStrip.tsx:133; call: POST /api/agents/:id/recover; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Answer**: via: components/KanbanBoard/NeedsYouStrip.tsx:105; call: answer-question; confirm: none; feedback: Success: no message, the dashboard data is only refreshed. Failure: global alert with the server's `error` text only (the `hint` is not shown).
- **Open**: via: components/KanbanBoard/NeedsYouStrip.tsx:140, :203; call: drawer or item.open(); confirm: none; feedback:
- **Retry start**: key: startAgent; via: components/activityFeed/RetryStartButton.tsx:8-13; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: Button reads 'Starting…'; success silent; 409 resumable: recovery dialog; else alert
- **Start agent**: key: startAgent; via: components/activityFeed/StartAgentButton.tsx:44-48; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: as Retry start
- **Start agent (row about feedback)**: via: components/activityFeed/StartAgentButton.tsx:32-42; call: opens the New conversation dialog in the issue's workspace with a prepared message; confirm: dialog; feedback: Toast 'The workspace of ID was not found, so no agent can start on this feedback.' when it is missing
- **Plan…**: key: plan; via: components/activityFeed/StartAgentButton.tsx:44-48; call: sets activeDialog 'plan', which nothing here renders; confirm: dialog; feedback: nothing happens
- **Question 1 | Request 2 …**: via: components/needsYou/NeedsYouRowActions.tsx:50-54; call: openPendingInputSubject for each agent that waits; confirm: none; feedback:

### Needs your decision block (`needs-you-issue-asks`)

- Code: src/dashboard/frontend/src/components/issue-view/IssueFlywheelAsks.tsx
- Address: /issues/ID and the drawer / Stage tab
- A click on the issue: title: nothing; how: already on the issue; other: link opens the target in a new tab

### To approve list (`to-approve-card`)

- Code: src/dashboard/frontend/src/components/toApprove/ToApproveCard.tsx
- Address: none (panel under the top-bar button)
- A click on the issue: title: tracker; how: link to the issue in Slack/Linear/GitHub/Jira's tracker, new tab (components/toApprove/ToApproveCard.tsx:49); other: never the drawer
- **Approve | Approve the edited text**: via: components/toApprove/ToApproveCard.tsx:226; call: POST /api/to-approve/:id/approve {revision, text?, projectKey?, answerFirst?, withFiles?}; confirm: none; feedback: entry moves to Decided; 'Nothing started: …' when so; failure text on the card
- **Edit | Undo the edit**: via: components/toApprove/ToApproveCard.tsx:230; call: local; confirm: none; feedback:
- **Decline**: via: components/toApprove/ToApproveCard.tsx:234; call: opens a box, then POST /api/to-approve/:id/decline {revision, reason?}; confirm: dialog; feedback: entry moves to Decided
- **Send | Send the edited answer | Do not send**: via: components/toApprove/ToApproveCard.tsx:227-233; call: approve / decline of an answer that Overdeck wrote; confirm: none; feedback:
- **Show me the answer first**: via: components/toApprove/ToApproveCard.tsx:196; call: option answerFirst; confirm: none; feedback:
- **Approve selected (n)**: via: components/toApprove/ToApproveList.tsx:95; call: approve one after another; confirm: none; feedback:

### Activity page (`activity-page`)

- Code: src/dashboard/frontend/src/components/ActivityPanel.tsx
- Address: /activity (?view=feed opens the feed)
- A click on the issue: title: selects panel (unfolds); how: see activity-issue-row and activity-group-row; other:
- **Feed | Diagnostics**: via: components/ActivityPanel.tsx; call: switch; confirm: none; feedback:
- **Close Activity**: via: App/AppRoutes.tsx:266; call: goes to the Board (onTabChange('kanban')); confirm: none; feedback:

### Issue row in Activity (`activity-issue-row`)

- Code: src/dashboard/frontend/src/components/activityFeed/IssueFeedRow.tsx
- Address: /activity?view=feed and right column
- A click on the issue: title: selects panel (unfolds); how: the row unfolds to IssueTimeline (components/activityFeed/IssueFeedRow.tsx:19); it does not open the issue; other: 'Open issue' inside the unfolded part
- **see activity-issue-timeline**: via: components/activityFeed/IssueTimeline.tsx; call: links; confirm: none; feedback:

### Grouped issues in Activity (`activity-group-row`)

- Code: src/dashboard/frontend/src/components/activityFeed/GroupFeedRow.tsx
- Address: /activity?view=feed and right column
- A click on the issue: title: drawer; how: group row unfolds; a member line -> store.openIssue (components/activityFeed/GroupFeedRow.tsx:8-11); other:

### Issue timeline in Activity (`activity-issue-timeline`)

- Code: src/dashboard/frontend/src/components/activityFeed/IssueTimeline.tsx
- Address: /activity?view=feed (unfolded row)
- A click on the issue: title: drawer; how: 'Open issue' -> store.openIssue (components/activityFeed/IssueTimeline.tsx:65); other: 'Full timeline' -> store.openIssue(id,'activity') (:66); link label from linkLabel()
- **Open issue**: via: components/activityFeed/IssueTimeline.tsx:65; call: store.openIssue; confirm: none; feedback:
- **Full timeline**: via: components/activityFeed/IssueTimeline.tsx:66; call: drawer, tab Activity; confirm: none; feedback:
- **Open conversation | Open on GitHub | Open Flywheel | Open Resources | Open Settings | Open Health | Open Usage | Open**: via: components/activityFeed/feedText.ts:74-85; call: openPath(link); confirm: none; feedback:

### Retry start and Start agent (`activity-start-buttons`)

- Code: src/dashboard/frontend/src/components/activityFeed/StartAgentButton.tsx
- Address: none (buttons in Needs-you rows)
- A click on the issue: title: nothing; how: buttons, not an issue link; other:
- **Retry start**: key: startAgent; via: components/activityFeed/RetryStartButton.tsx:8-13; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: Button reads 'Starting…'; success silent; 409 resumable: recovery dialog; else alert
- **Start agent**: key: startAgent; via: components/activityFeed/StartAgentButton.tsx:44-48; call: POST /api/agents {issueId, projectId}; confirm: none; feedback: as Retry start
- **Start agent (row about feedback)**: via: components/activityFeed/StartAgentButton.tsx:32-42; call: opens the New conversation dialog in the issue's workspace with a prepared message; confirm: dialog; feedback: Toast 'The workspace of ID was not found, so no agent can start on this feedback.' when it is missing
- **Plan…**: key: plan; via: components/activityFeed/StartAgentButton.tsx:44-48; call: sets activeDialog 'plan', which nothing here renders; confirm: dialog; feedback: nothing happens

### Plan window (`plan-window`)

- Code: src/dashboard/frontend/src/components/PlanDialog.tsx
- Address: none (no address; a reload closes it, planning goes on)
- A click on the issue: title: nothing; how: the issue is the subject; no link to it; other:
- **Plan with me**: via: components/PlanDialog.tsx:875-879; call: POST /api/issues/:id/start-planning, auto:false; confirm: none; feedback: setup steps, then the terminal
- **Plan automatically**: via: components/PlanDialog.tsx:882-887; call: same, auto:true; confirm: none; feedback: same, or the window closes when 'Stay and watch' is off
- **Resume Planning**: via: components/PlanDialog.tsx:744-748; call: same call with the default options; confirm: none; feedback: same
- **Abort Planning | Stop (footer) | Abort (error)**: via: components/PlanDialog.tsx:736, :997, :1045 -> :520; call: POST /api/issues/:id/abort-planning: issue back to Todo; confirm: dialog; feedback: window closes; failure: error step
- **Stop (header)**: via: components/PlanDialog.tsx:651 -> :512 -> :377-401; call: DELETE /api/planning/:id, then POST /api/issues/:id/complete-planning {skipKill:true}: issue becomes Planned; confirm: none; feedback: window closes; toast only for a warning about tasks
- **Done**: via: components/PlanDialog.tsx:1006-1018; call: same call as the header 'Stop'; confirm: none; feedback: window closes
- **Generate Tasks**: via: components/PlanDialog.tsx:359, :972; call: POST /api/issues/:id/generate-tasks; confirm: none; feedback:
- **Tasks | Terminal**: via: components/PlanDialog.tsx:990-996; call: switches the view; confirm: none; feedback:
- **Retry**: via: components/PlanDialog.tsx:1053-1062; call: start-planning again, always auto:false; confirm: none; feedback: setup steps
- **Close**: via: components/PlanDialog.tsx:662; call: planning goes on in the background; confirm: none; feedback:

### Plan setup progress (`plan-setup-screen`)

- Code: src/dashboard/frontend/src/components/PlanSetupScreen.tsx
- Address: none (step inside the plan window)
- A click on the issue: title: nothing; how: progress only; other:

### Plan approval dialog (`plan-approval-dialog`)

- Code: src/dashboard/frontend/src/components/PlanApprovalDialog.tsx
- Address: none
- A click on the issue: title: nothing; how: only a name in the header; other:
- **Approve Plan**: via: components/PlanApprovalDialog.tsx:126; call: POST /api/agents/:id/plan-action or /api/conversations/:name/plan-action, approve-manual (lib/planAction.ts:18-19); confirm: none; feedback: Toast 'Plan approved for X' / 'Plan action failed: …'
- **Request Changes, then Send Feedback**: via: components/PlanApprovalDialog.tsx:101, :111; call: same, reject-feedback + text; confirm: none; feedback: Toast 'Plan feedback sent to X'
- **Minimize**: via: components/PlanApprovalDialog.tsx:86, :143; call: hides it here; stays in Activity; confirm: none; feedback:

### God View issue orb (`god-view-orb`)

- Code: src/dashboard/frontend/src/components/GodView/confluence/GodViewConfluence.tsx
- Address: /god-view
- A click on the issue: title: selects panel: the issue rail inside the canvas; how: onSelect -> setRailId, GodViewConfluence.tsx:149; feed row onIssueSelect -> setRailId, :179; other: A feed row opens nothing when its issue has no orb now (the rail needs the orb).

### God View issue panel (`god-view-issue-rail`)

- Code: src/dashboard/frontend/src/components/GodView/confluence/IssueRail.tsx
- Address: /god-view (the open rail is not in the URL)
- A click on the issue: title: nothing: id and title are text; how: 'Open issue page →' -> navigateToConfluenceIssue, GodViewConfluence.tsx:34,158: pushes /issues/&lt;id>, so simple page in simple mode, drawer in advanced mode; other: 'Tracker ↗' opens GitHub, only for PAN-&lt;n> and KRUX-&lt;n>
- **Open issue page →**: via: src/dashboard/frontend/src/components/GodView/confluence/IssueRail.tsx:125; call: navigates to /issues/&lt;id>; confirm: none; feedback: leaves God View
- **Tracker ↗**: via: src/dashboard/frontend/src/components/GodView/confluence/IssueRail.tsx:129; call: link to github.com; confirm: none; feedback: new tab
- **✕**: via: src/dashboard/frontend/src/components/GodView/confluence/IssueRail.tsx; call: closes the rail (also Esc); confirm: none; feedback: nothing

### Resources: held by issue (`resources-held-by-issue`)

- Code: src/dashboard/frontend/src/components/resources/HeldByIssueSection.tsx
- Address: /resources
- A click on the issue: title: id: simple page (simple mode) or drawer (advanced mode); title: nothing; how: navigateToIssue, HeldByIssueSection.tsx:125; other: ▸ opens the row; 'Terminal' goes to the Agents page
- **Terminal**: via: src/dashboard/frontend/src/components/resources/HeldByIssueSection.tsx:181; call: onOpenTerminal(paneId) -> tab /agents; confirm: none; feedback: The Agents page opens with nothing selected
- **Stop**: key: agent-stop; via: src/dashboard/frontend/src/components/resources/ResourceActionDialog.tsx; call: POST preview, then POST execute with confirmToken (contracts RESOURCE_ACTION_*_ENDPOINT); confirm: dialog; feedback: Success: the dialog closes. Partial: 'Not everything was done' with the outcomes. Failure: error text in the dialog.

### Resources: container stack card (`resources-stack-card`)

- Code: src/dashboard/frontend/src/components/resources/StackCard.tsx
- Address: /resources
- A click on the issue: title: expands the services; the issue cannot be opened from here; how: onToggle, StackCard.tsx:59; other: none
- **Start**: via: src/dashboard/frontend/src/components/resources/StackCard.tsx; call: POST /api/resources/stacks/:issueId/start (containers, not an agent); confirm: none; feedback: Button says 'Working'. Success: the page reads again. Failure: nothing is shown.
- **Stop**: via: src/dashboard/frontend/src/components/resources/StackCard.tsx; call: POST /api/resources/stacks/:issueId/stop; confirm: none; feedback: same: a failure is silent
- **Pause**: via: src/dashboard/frontend/src/components/resources/StackCard.tsx; call: POST /api/resources/stacks/:issueId/pause; confirm: none; feedback: same: a failure is silent
- **Tear down**: via: src/dashboard/frontend/src/components/resources/StackCard.tsx:82,108; call: opens TeardownModal; confirm: typed; feedback: see resources-teardown-dialog
- **Start / Stop / Pause / Unpause / Restart (one service)**: via: src/dashboard/frontend/src/components/resources/MachineRoom.tsx:95; call: POST /api/resources/docker/container/:id/:action; confirm: none; feedback: a failure is silent
- **Logs**: via: src/dashboard/frontend/src/components/resources/MachineRoom.tsx; call: GET /api/resources/docker/container/:id/logs; confirm: none; feedback: logs panel
- **Raise limit**: via: src/dashboard/frontend/src/components/resources/StackCard.tsx:100; call: nothing (no onClick); confirm: none; feedback: nothing
- **Create issue**: via: src/dashboard/frontend/src/components/resources/StackCard.tsx:101; call: nothing (no onClick); confirm: none; feedback: nothing
- **Terminal (service)**: via: src/dashboard/frontend/src/components/resources/MachineRoom.tsx:164; call: nothing: onContainerTerminal is never passed by ResourcesPanel; confirm: none; feedback: nothing

### Tear down stack dialog (`resources-teardown-dialog`)

- Code: src/dashboard/frontend/src/components/resources/TeardownModal.tsx
- Address: none
- A click on the issue: title: nothing; how: no link; other: none
- **Tear down**: via: src/dashboard/frontend/src/components/resources/TeardownModal.tsx:57; call: POST /api/resources/stacks/:issueId/teardown {confirmToken, typedText}; confirm: typed; feedback: Success: closes. Failure: error text in the dialog.

### Resources: other issue rows (`resources-other-rows`)

- Code: src/dashboard/frontend/src/components/resources/PaidResourcesSection.tsx (also AgentGroupsSection, DiskBreakdownSection, HistorySection)
- Address: /resources
- A click on the issue: title: Paid resources: the id opens simple page or drawer. Finished: 'Open issue' does the same. History: 'Open &lt;ID>' does the same. Disk rows and terminal panes: nothing, the id is text.; how: navigateToIssue: PaidResourcesSection.tsx:110, AgentGroupsSection.tsx:197, history/historyTargets.ts:71; other: none
- **Release session**: key: agent-release; via: src/dashboard/frontend/src/components/resources/AgentGroupsSection.tsx:207; call: resource action preview + execute; confirm: dialog; feedback: as Stop in held by issue
- **Release all finished**: key: finished-release-all; via: src/dashboard/frontend/src/components/resources/AgentGroupsSection.tsx:65; call: resource action preview + execute; confirm: dialog; feedback: as above
- **Remove now**: key: remove-kept-volume; via: src/dashboard/frontend/src/components/resources/DiskBreakdownSection.tsx; call: resource action preview + execute; confirm: dialog; feedback: as above
- **Tear down**: via: src/dashboard/frontend/src/components/resources/DiskBreakdownSection.tsx:195; call: opens TeardownModal; confirm: typed; feedback: see the dialog

### Agents page: live list (`agents-live-row`)

- Code: src/dashboard/frontend/src/components/Agents/live/LiveAgentsView.tsx
- Address: /agents?show=live|stuck&entry=&lt;id>
- A click on the issue: title: selects panel (the preview beside the list); how: row select in LiveAgentsView; 'Open', Enter or double-click -> openLiveEntry, LiveAgentRow.tsx:77-103; other: Open on an agent leads to the agent's session pane in the project's Command Deck (/command-deck/&lt;project>), not to the issue. On a conversation: /conv/&lt;name>. On an agent of no registered project: /issues/&lt;id>.
- **Open**: via: src/dashboard/frontend/src/components/Agents/live/LiveAgentRow.tsx:77-103; call: navigation, see clickOnIssue; confirm: none; feedback: page change
- **Start agent**: via: src/dashboard/frontend/src/components/Agents/FleetAgentsView.tsx:139-142; call: onNavigateToIssues -> Board tab (App/AppRoutes.tsx:229); confirm: none; feedback: The Board opens; nothing starts

### Agents page: history tree (`agents-directory-tree`)

- Code: src/dashboard/frontend/src/components/Agents/directory/ (tree, list, detail)
- Address: /agents?view=history&node=&lt;node>&entry=&lt;id>&window=&lt;window>
- A click on the issue: title: selects panel: an issue node filters the list; a list row opens the detail; how: tree node selection sets ?node=, row selection sets ?entry=; other: The issue itself opens only from the detail ('Open issue')

### Agents page: issue block (`agents-issue-context`)

- Code: src/dashboard/frontend/src/components/Agents/directory/DirectoryIssueContext.tsx
- Address: /agents?entry=&lt;agent id>
- A click on the issue: title: nothing: id and title are text; the button 'Open issue' opens the drawer, in simple mode too; how: openIssue(issueId,'overview'), DirectoryIssueContext.tsx:43; other: PR #n opens the forge in a new tab
- **Actions menu (registry)**: key: *; via: src/dashboard/frontend/src/components/Agents/directory/DirectoryIssueContext.tsx:83; call: IssueActionMenu mode=primary-strip; confirm: none; feedback: Per action. Errors open an alert dialog with the server's text.
- **Open issue**: via: src/dashboard/frontend/src/components/Agents/directory/DirectoryIssueContext.tsx:43; call: store.openIssue; confirm: none; feedback: drawer
- **Message worker**: via: src/dashboard/frontend/src/components/Agents/directory/DirectoryDetail.tsx:111; call: opens TellComposer; confirm: none; feedback: only for workers

### Issue link in a conversation (`conversation-issue-link`)

- Code: src/dashboard/frontend/src/components/chat/TranscriptIssueLink.tsx
- Address: none
- A click on the issue: title: drawer over the conversation, in both modes; how: openIssue(id,'overview',href), TranscriptIssueLink.tsx:49-53; other: Ctrl, Cmd, Shift, Alt or middle click: tracker in a new tab. On the phone, in pop-out windows, and for a repository that is no registered project: always the tracker in a new tab.

### Conversation menu issue entries (`conversation-menu-issue`)

- Code: src/dashboard/frontend/src/components/chat/header/ConversationHeaderMenu.tsx
- Address: none
- A click on the issue: title: drawer over the Board; how: 'Open in Work' pushes /work/board?project=…&issue=…, ConversationHeaderMenu.tsx:58-77; other: 'Acceptance results' and 'Team notes' open the same drawer on another tab; 'Delivery metrics' opens /work/analytics?…&issue=…
- **Open in Work**: via: src/dashboard/frontend/src/components/chat/header/ConversationHeaderMenu.tsx:77; call: workLink('board'); confirm: none; feedback: The conversation page is left
- **Delivery metrics**: via: src/dashboard/frontend/src/components/chat/header/ConversationHeaderMenu.tsx:101; call: workLink('analytics'); confirm: none; feedback: With experimental features off: an 'unavailable' page
- **Acceptance results**: via: src/dashboard/frontend/src/components/chat/header/ConversationHeaderMenu.tsx:122; call: drawer tab acceptance; confirm: none; feedback: navigation
- **Team notes**: via: src/dashboard/frontend/src/components/chat/header/ConversationHeaderMenu.tsx:144; call: drawer tab team; confirm: none; feedback: navigation
- **Link to ticket…**: via: src/dashboard/frontend/src/components/chat/LinkIssueDialog.tsx:72; call: opens the link dialog; confirm: dialog; feedback: see link-to-ticket-dialog

### Link to ticket dialog (`link-to-ticket-dialog`)

- Code: src/dashboard/frontend/src/components/chat/LinkIssueDialog.tsx
- Address: none
- A click on the issue: title: nothing; how: text field; other: none
- **Link**: via: src/dashboard/frontend/src/components/chat/LinkIssueDialog.tsx:91; call: PATCH /api/conversations/:name/issue {issueId}; confirm: none; feedback: Toast 'Linked to &lt;ID>'. Failure: the server's text in the dialog.
- **Unlink**: via: src/dashboard/frontend/src/components/chat/LinkIssueDialog.tsx:169; call: PATCH /api/conversations/:name/issue {issueId:null}; confirm: none; feedback: Toast 'Unlinked from the ticket'

### Agent menu in the issue (`drawer-agent-menu`)

- Code: src/dashboard/frontend/src/components/drawer/DrawerAgentSession.tsx
- Address: none (?tab=conversation&agent=&lt;id> in the drawer)
- A click on the issue: title: selects panel: another session in the same tab; how: onSelectAgent; other: none

### Search window (`search-window`)

- Code: src/dashboard/frontend/src/components/search/SearchModal.tsx
- Address: none
- A click on the issue: title: drawer over the Board: the present page is left; how: handleSelectIssueFromSearch: setActiveTab('kanban') + openIssue, App.tsx:494-497; other: 'Open in tracker' opens a new tab (SearchResults.tsx:136)
- **Show completed**: via: src/dashboard/frontend/src/components/search/SearchModal.tsx:208-218; call: a checkbox that no code reads; confirm: none; feedback: nothing changes
- **Open in tracker**: via: src/dashboard/frontend/src/components/search/SearchResults.tsx:136; call: window.open; confirm: none; feedback: new tab

### Command palette issue rows (`command-palette-issue`)

- Code: src/dashboard/frontend/src/components/CommandPalette.tsx
- Address: none
- A click on the issue: title: drawer over the present page, in both modes; how: openIssue, CommandPalette.tsx:651; other: 'Running Agents' row 'Working on &lt;ID>' also opens the issue, not the agent (:664). Memory hit with an issue: drawer (:793). 'Workspaces' row: the workspace page, not the issue.
- **New issue…**: via: src/dashboard/frontend/src/components/palette-issue-actions.ts:14; call: openStartIssueDialog; confirm: dialog; feedback: see start-issue-dialog

### Start an issue dialog (`start-issue-dialog`)

- Code: src/dashboard/frontend/src/components/Stage/HomePane/StartIssueDialog.tsx
- Address: none
- A click on the issue: title: An issue somebody works on opens: simple page or drawer. Others go into the field first.; how: navigateToIssue in open(), StartIssueDialog.tsx; other: none
- **Start &lt;ID>**: via: src/dashboard/frontend/src/components/Stage/HomePane/startIssue.ts:25; call: POST /api/agents {issueId, guardrailAcknowledged?}; confirm: dialog; feedback: Toast 'Started &lt;ID>' and the dialog closes
- **Start anyway**: via: src/dashboard/frontend/src/components/Stage/HomePane/StartIssueDialog.tsx:253; call: POST /api/agents {issueId, guardrailAcknowledged:true}; confirm: dialog; feedback: as above
- **Plan &lt;ID>…**: via: src/dashboard/frontend/src/components/Stage/HomePane/StartIssueDialog.tsx:49; call: PlanDialog -> POST /api/issues/:id/start-planning; confirm: dialog; feedback: setup steps in the plan dialog
- **Open &lt;ID>**: via: src/dashboard/frontend/src/components/Stage/HomePane/StartIssueDialog.tsx:50; call: navigateToIssue; confirm: none; feedback: navigation

### Analytics issue rows (`analytics-issue-rows`)

- Code: src/dashboard/frontend/src/components/MetricsPage.tsx
- Address: /work/analytics?project=&lt;key>&issue=&lt;id>
- A click on the issue: title: drawer over Analytics, in both modes; how: AppLink workHrefWith(search,{issue}): analytics/spendRows.tsx:52, delivery-steps.tsx:178; other: An agent row opens the drawer on its conversation (&tab=conversation&agent=). A conversation row opens /conv/. The PR number is text.
- **Show issues / Hide issues**: via: src/dashboard/frontend/src/components/DeliveryMetricsPanel.tsx:134; call: opens the list; confirm: none; feedback: list

### Usage issue rows (`usage-issue-rows`)

- Code: src/dashboard/frontend/src/components/usage/spend/Breakdown.tsx
- Address: /usage?metric=cost&period=90d&breakdown=issue&focus=&lt;id>
- A click on the issue: title: id: simple page or drawer; the title beside it: nothing; how: navigateToIssue: Breakdown.tsx:144, BudgetReservationsSection.tsx:67, RecentSessions.tsx:47 (whole row), limits/LimitCard.tsx:47; other: none

### Cost breakdown dialog (`cost-breakdown-dialog`)

- Code: src/dashboard/frontend/src/components/CostBreakdownModal.tsx
- Address: none
- A click on the issue: title: nothing: the id is only in the dialog title; how: no link; other: 'Open in Usage' goes to /usage focused on the issue
- **Open in Usage**: via: src/dashboard/frontend/src/components/CostBreakdownModal.tsx:106; call: navigation; confirm: none; feedback: page change

### Timelapse issue point (`timelapse-issue-link`)

- Code: src/dashboard/frontend/src/components/timelapse/TimelapseView.tsx
- Address: phone: /m/timelapse?project=&lt;key>&issue=&lt;id>
- A click on the issue: title: desktop: simple page or drawer; phone: the issue sheet; how: TimelapseView.tsx:263,279 -> navigateToIssue (TimelapsePane.tsx:29); phone: phoneIssueSheetPath, MobileTimelapseScreen.tsx:135-137; other: 'Open conversation …', 'Open session of …'
- **Open issue &lt;ID>**: via: src/dashboard/frontend/src/components/timelapse/TimelapseView.tsx:279; call: navigation; confirm: none; feedback: page change

### System health issue rows (`system-health-issue`)

- Code: src/dashboard/frontend/src/components/SystemHealthPill.tsx
- Address: none (popover in the top bar)
- A click on the issue: title: 'Open' opens the drawer, in both modes; the text rows open nothing; how: openAttentionIssue -> openIssue, SystemHealthPill.tsx:231-236,312-313; other: none
- **Kill**: via: src/dashboard/frontend/src/components/SystemHealthPill.tsx; call: agent: useKillAgent; specialist: POST /api/specialists/:project/:issue/:type/kill; confirm: dialog; feedback: 'Killing…'. Specialist or container failure: nothing is shown (no onError)
- **Remove**: via: src/dashboard/frontend/src/components/SystemHealthPill.tsx; call: DELETE /api/resources/docker/container/:id; confirm: dialog; feedback: as above

### Health and Deacon pages (`health-and-deacon-pages`)

- Code: src/dashboard/frontend/src/components/HealthDashboard.tsx, src/dashboard/frontend/src/components/DeaconActivityView.tsx
- Address: /health and /deacon
- A click on the issue: title: nothing; how: no handler; other: none

### Phone: pipeline list (`phone-pipeline-row`)

- Code: src/dashboard/frontend/src/components/mobile/MobilePipeline.tsx
- Address: /m/pipeline
- A click on the issue: title: sheet (full-screen phone issue page); how: onOpen(issue.identifier), MobilePipeline.tsx:87; other: none

### Phone: issue sheet (`phone-issue-sheet`)

- Code: src/dashboard/frontend/src/components/mobile/MobileIssueSheet.tsx
- Address: /m/pipeline?issue=&lt;id>[&event=&lt;kind>&at=&lt;iso>]
- A click on the issue: title: it is the issue page itself; how: MobileApp route; other: 'Open in tracker' opens a new tab
- **Open in tracker**: via: src/dashboard/frontend/src/components/mobile/MobileIssueSheet.tsx:120-128; call: link; confirm: none; feedback: new tab
- **Open one / N tabs**: via: src/dashboard/frontend/src/components/mobile/IssueSheetSections.tsx:228-252; call: opens a browser tab of the issue, or /m/browser?issue=; confirm: none; feedback: the tab
- **Back**: via: src/dashboard/frontend/src/components/mobile/IssueSheetSections.tsx (SheetHeader); call: back to the list; confirm: none; feedback: list

### Phone: Needs you cards (`phone-needs-you`)

- Code: src/dashboard/frontend/src/components/mobile/MobileNeedsYou.tsx
- Address: /m?subject=&lt;id>
- A click on the issue: title: opens the card, never the issue; how: no handler for the issue id, MobileNeedsYou.tsx:244; other: 'Open' on a conversation opens it full screen (:57)
- **Answer (question form)**: via: PendingQuestionForm in src/dashboard/frontend/src/components/mobile/MobileNeedsYou.tsx; call: answers the pending question; confirm: none; feedback: not collected here
- **Open**: via: src/dashboard/frontend/src/components/mobile/MobileNeedsYou.tsx; call: /m?conversation=&lt;id>; confirm: none; feedback: conversation

### Phone: To approve cards (`phone-to-approve`)

- Code: src/dashboard/frontend/src/components/toApprove/ToApproveCard.tsx
- Address: /m?tab=to-approve[&entry=&lt;id>]
- A click on the issue: title: tracker, in a new tab, on both devices; how: href target.issueUrl, ToApproveCard.tsx:48-49; other: without a tracker URL: plain text
- **Approve / Approve the edited text (an answer: Send / Send the edited answer)**: via: src/dashboard/frontend/src/components/toApprove/ToApproveCard.tsx:226-227; call: POST /api/to-approve/:id/approve {revision}; confirm: none; feedback: 'Sending…' on the button; the rest not collected here
- **Decline / Decline the message (an answer: Do not send)**: via: src/dashboard/frontend/src/components/toApprove/ToApproveCard.tsx:205,220,233-234; call: onDecline(entry, reason); confirm: dialog; feedback: not collected here

### The phone app (`phone-app`)

- Code: apps/mobile/src/shell/MachineView.tsx
- Address: ai.overdeck.app (iOS, Android)
- A click on the issue: title: sheet, as on /m; how: MobileApp, rendered by MachineView.tsx; other: A notification opens its /m path in the app (shell/notificationLink.ts:15-30 accepts only /m paths)

### Links from outside (`outside-links`)

- Code: src/dashboard/frontend/src/App/routes.ts
- Address: /issues/&lt;id>, /m/pipeline?issue=&lt;id>, ?issue=&lt;id>, /command-deck/&lt;project>/&lt;id>
- A click on the issue: title: /issues/&lt;id>: simple page (simple mode) or drawer (advanced); with ?agent= the drawer in both. ?issue=&lt;id> on any page: drawer in both. /command-deck/&lt;project>/&lt;id>: Stage issue tab. /m/pipeline?issue=&lt;id>: phone sheet on every device.; how: issueRouteSurface and getCockpitRouteFromPath, App/routes.ts; applyIssueRoute, App.tsx ~322-340; syncDrawerFromUrl; other: none

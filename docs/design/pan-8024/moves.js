// [view, recordIds, names of proposals that remove it, rows]; row = [function, words of the recorded actions it covers, A, B, C]
const D='Drawer',S0='As today';
const MOVES=[
['Simple issue page',['simple-issue-page'],'abc',[
 ['The next step as one button: merge, start, get unstuck, fix the findings',['Merge to main','Start work','Get it unstuck','Tell the agent to fix them'],'Top of the drawer','Top of the drawer, short and full','Top of the panel'],
 ['See what changed',['See what changed'],'Tab Changes','Tab Changes, after "Show everything"','Button Changes, opens the full page'],
 ['Answer a question, with the piece of terminal when the question cannot be quoted',['Answer','Send answer','Answer in the terminal'],'Question card at the top','Question card at the top','Question card at the top'],
 ['Write to the agent',['Tell the agent something','Send'],'Message box at the bottom, now the full one','The same','The same'],
 ['The work told in sentences, the usual time of a step, the browser pages of the agent',['Browser tab link'],'Overview, "Latest"; the full story in tab Conversation, choice "Short"','Short form','Panel; the full story on the full page'],
 ['Show who is talking: work agent, planner, reviewer',['Advanced — the machinery'],'Tab Conversation','Tab Conversation','Full page, tab Conversation'],
 ['Get help',['Get help'],'Actions menu','Bottom of the short form','Actions menu'],
 ['The switch between Simple and Advanced',['Simple | Advanced'],'<span class="go">Ends</span>','Becomes "Show everything" and "Show less"','<span class="go">Ends</span>']]],
['Ticket page for many repositories',['ticket-workspace-page'],'a',[
 ['Pull request, checks, changed files and review for each repository',['Merge on GitHub','files changed','Full review'],'Tab Repositories',S0,S0],
 ['Collect pull requests, add a repository',['Gather PRs','Add repository'],'Tab Repositories',S0,S0],
 ['Linked conversations',['Link a conversation','Conversation row'],'Tab Conversation',S0,S0],
 ['Ways to other places',['Workspaces','Terminal and plan','Open in <tracker>'],'Button Tracker, tab Folder',S0,S0]]],
['Terminal and plan',['workspace-tools-view'],'ac',[
 ['Git: state against main, fetch, update from main',['Sync main','Refresh'],'Tab Folder',S0,'Tab Folder'],
 ['Run, restart, stop the app; change the command',['Run / Restart','Edit / Save'],'Tab Folder',S0,'Tab Folder'],
 ['Files and editor, terminal, memory notes, time lapse',['Files / Editor','Timelapse'],'Tab Folder',S0,'Tab Folder'],
 ['Conversations of this folder',['All conversations'],'Tab Conversation',S0,'Tab Conversation'],
 ['Folders without an issue',[],'Keep this page',S0,'Keep this page']]],
['Hover card',['issue-peek'],'c',[
 ['Follow an agent in the dock',['pop into dock'],S0,S0,'Actions menu, "Follow in the dock"'],
 ['A quick look without a click',[],S0,S0,'<span class="go">Ends</span>, one click opens the panel']]],
['Backlog side panel',['backlog-side-panel'],'abc',[
 ['Start now, plan, plan again, unpark, close what is already done',['Start now','Plan…','Close issue','Unpark','Plan automatically'],'Top of the drawer; the rest in Actions','The same','Top of the panel; the rest in Actions'],
 ['What it waits for: confirm, remove, add',['Not needed'],'Overview, "Why it waits"','"Why it waits"','"Why it waits"'],
 ['Code areas and "one at a time"',['Remove, Confirm','Parallel lane'],'Overview, "Why it waits"','"Why it waits"','"Why it waits"'],
 ['Release, park, blocks main, its turn: in order, first, never',['Release, start in its turn','Ready, Release','Its turn'],'Actions, "Plan ahead"','The same','The same'],
 ['The objection of the check: read, dismiss, park',['Read the objection'],'Overview, "Why it waits"','"Why it waits"','"Why it waits"'],
 ['All other actions',['Actions (registry'],'Actions menu','Actions menu','Actions menu']]],
['God View panel',['god-view-issue-rail'],'abc',[
 ['Open the issue, tracker, close',['Open issue page','Tracker','✕'],D,D,'Panel'],
 ['Agents with model, how lively they are, how fresh the state is, the last events',[],'Tabs Conversation and Activity','Tabs Conversation and Activity','Full page, the same tabs']]],
['Issue block on the Agents page',['agents-issue-context'],'ac',[
 ['Actions, open the issue, write to the agent',['Actions menu','Open issue','Message worker'],D,S0,'Panel'],
 ['Can it merge, is it pushed, how far is it from main',[],'Tab Changes',S0,'Full page, Changes'],
 ['Who started the agent',[],'One line on the Agents page',S0,'One line on the Agents page']]],
['Buttons in the unfolded row, left column',['left-issue-row-expanded'],'ac',[
 ['Start, resume, merge',['▶ Start','Merge'],'Top of the drawer',S0,'Top of the panel'],
 ['Start and open the app, test stack: logs, rebuild, restart, stop, remove',['start app','UAT group'],'Overview, "Test stack"',S0,'Full page, "Test stack"'],
 ['Clean up a closed issue, full screen',['Cleanup','Expand issue'],'Actions, "Full page"',S0,'Actions, "Full page"'],
 ['Menu of an agent row: pause, resume, stop, restart with another model, wipe',['agent row menu'],'Stays in the left column',S0,'Stays in the left column']]],
['Loop',['work-loop'],'ac',[
 ['Start; without a plan it plans and then builds',['Start (S)'],'"Plan and start…", everywhere',S0,'The same as A'],
 ['Answer and approve with the keyboard',['Answer →','Approve (A)'],'Home and drawer, the same keys',S0,'View "Needs me", the same keys'],
 ['Pull requests, merge',['PR','Merge'],'Work, Merge',S0,'View "Ready to merge"'],
 ['Issues, questions and pull requests side by side',[],'<span class="go">Ends</span>',S0,'<span class="go">Ends</span>']]],
['Awaiting merge',['awaiting-merge-page','merge-policy-roster','merge-train','merge-train-rows'],'ac',[
 ['Merge, retry, cancel, schedule again, ship the version',['Merge (queue row)','Merge','Cancel','Retry','Schedule again','Merge / Retry','Ship version','Merge alone'],'Work, Merge',S0,'View "Ready to merge"'],
 ['Force an approval or a merge',['Force Approve','Force Merge'],'Work, Merge; and Danger in the drawer',S0,'View "Ready to merge"; and Danger on the full page'],
 ['Try the change first, batches, rebuild, what to test',['UAT / Rebuild','What to test','Merge batch','Start & open','Rebuild','Retry batch assembly'],'Work, Merge',S0,'View "Ready to merge"'],
 ['Merge train on or off, for all or one project',['Merge train On','Train (per project)'],'Work, Merge',S0,'View "Ready to merge"'],
 ['Merge by itself, or hold for me',['Auto / Hold'],'Work, Merge; and Overview',S0,'View "Ready to merge"; and full page']]],
['Order books',['order-books-page','order-book-issue-row'],'a',[
 ['Queue, draft, archive, restore, pause and resume pickup',['Queue book','Pause pickup'],'Backlog, Order books',S0,S0],
 ['Add and remove issues, together or one at a time, options',['+ Add issues','Remove (in a problem','Run one at a time','Options','Remove'],'Backlog, Order books',S0,S0],
 ['Start the Flywheel, choose homes',['Start Flywheel','Choose homes'],'Backlog, Order books',S0,S0]]],
['Home, Advanced',['home-advanced','home-advanced-ready-row','home-advanced-working-row'],'ac',[
 ['Merge, start, plan, resume, recover, fix the findings',['Merge','Start work','Start planning','Recover','Tell it to fix them','Resume'],'The one button of the row and of the drawer',S0,'The one button of the row and of the panel'],
 ['Open changes, terminal, conversation',['Diff','Terminal','Open'],'Tabs in the drawer',S0,'Full page'],
 ['Columns for agent and cost',['(sections)'],'Button on Home, "Show agents and cost"',S0,'Column choice in Work']]],
['Second search window',['search-window'],'ac',[
 ['Find closed issues too, open in the tracker',['Show completed','Open in tracker'],'In the one search window',S0,'In the one search window']]]];
const ENDS=[
['The Simple page as a page of its own','abc','Its content stays at the top of the drawer.'],
['A setting that always shows issues in a short form','ac','Only B keeps one.'],
['The Backlog list beside its panel','ab','The drawer covers a part of the list. In C the list stays usable.'],
['Issues, questions and pull requests side by side in Loop','ac','The three lists stay, on Home and in Work.'],
['Two different Homes','ac','One Home with extra columns, if you want them.'],
['The large drawer with all tabs over a list','c','The full page has them.'],
['The quick look with the mouse, without a click','c','The panel needs one click.']];

/**
 * PAN-2908 · C-SIMPLE §3.1.6 — the plain string catalog + banned-words lint.
 *
 * The copy of Home and the words of an issue must live in this catalog (or in userFacingState.ts) and
 * must not contain internal jargon. The lint test
 * (src/lib/__tests__/simple-foundations.test.ts) scans both this catalog and
 * the source of the plain components.
 */
import { PLANNED_NOT_STARTED } from '../issueStateWords';

/** The button of an issue whose agent got stuck, the same in the drawer, on Home and on the Board. */
export const RECOVER_LABEL = 'Recover agent';

/** The button of an issue whose review found problems, and the message that it sends to the agent. */
export const FIX_FINDINGS_LABEL = 'Tell the agent to fix them';
export const FIX_FINDINGS_MESSAGE = 'Please address the review findings and get this back to green.';

/** Internal jargon that must never appear in these user-facing strings. */
export const BANNED_WORDS: RegExp[] = [
  /\bconvoy\b/i,
  /\bspecialists?\b/i,
  /\bcloister\b/i,
  /\bdeacon\b/i,
  /\bxbrief\b/i,
  /\bvbrief\b/i,
  /\bbeads?\b/i,
  /\bgates?\b/i,
  /\bUAT\b/,
  /\bflywheel\b/i,
  /\bverb badge\b/i,
  /\bpipeline phase\b/i,
  /\bdanger zone\b/i,
  /\bharness\b/i,
  /\bworkspace\b/i,
  /\btmux\b/i,
  /\bworktree\b/i,
  /\bvBRIEF\b/i,
];

export function findBannedWords(text: string): string[] {
  return BANNED_WORDS.filter((re) => re.test(text)).map((re) => re.source);
}

/**
 * Chrome strings of Home and set-up (section titles, hints, empty states).
 * State-specific labels live in ./userFacingState.ts and are linted too.
 */
export const SIMPLE_STRINGS = {
  home: {
    greetingFallback: 'Hello.',
    needsYouTitle: 'Needs you',
    needsYouSub: 'Work pauses until you answer. Everything else keeps going.',
    workingTitle: 'Working now',
    workingSub: "Nothing for you to do on these — you'll be told when they're ready.",
    readyTitle: 'Ready to merge',
    doneTitle: 'Finished',
    chipNoProject: 'Not in a project',
    chipAddProject: 'Add a project…',
    nothingNeedsYou: 'Nothing needs you right now. Nice.',
    // PAN-8034 — one project on Home. `{project}` is its name, `{n}` the number outside it.
    nothingNeedsYouIn: 'Nothing in {project} needs you.',
    nothingKnownNeedsYouIn: 'Nothing known in {project} needs you.',
    oneWaitsOutside: '{n} more waits outside {project}.',
    moreWaitOutside: '{n} more wait outside {project}.',
    showAllProjects: 'Show all projects',
    readingProjects: 'Reading your projects…',
    projectChoice: 'Project shown on Home',
    quietEmpty: 'Nothing here yet.',
    everythingElseMoving: 'Everything else is moving on its own.',
    othersWaitingSub: 'Some work below is waiting to start or has hit a problem.',
    readyToStartTitle: PLANNED_NOT_STARTED,
    readyToStartSub: 'The plan is written. Nothing starts until you press Start work.',
    troubleTitle: 'Having trouble',
    troubleSub: 'These hit a problem. You can nudge them from here; none is waiting on an answer.',
    waitingDecisionTitle: 'A decision is waiting',
    startFailed: 'The start failed',
    startAgain: 'Start again',
    starting: 'Starting…',
    // PAN-6033 — the one-sheet Home layout.
    sheetTitle: 'How can I help you?',
    statusNeedYou: 'need you',
    statusWorking: 'being worked on',
    statusPaused: 'paused',
    statusReady: 'ready to merge',
    statusFinished: 'finished this week',
    readyWhenYouAreTitle: 'Ready when you are',
    readyWhenYouAreSub: 'Nothing here is blocked. Each one waits for your go-ahead, and nothing starts or merges by itself.',
    subReadyToMerge: 'Ready to merge',
    subReadyToMergeSub: 'all checks passed',
    subPlanWritten: 'Plan is written',
    subPlanWrittenSub: 'press Start work when you want it built',
    subJustFiled: 'Just filed',
    subJustFiledSub: 'from your conversations today',
    workingSheetSub: 'Nothing for you to answer. A row that hit a problem has a button to nudge it.',
    hitAProblem: 'Hit a problem',
    pausedByYou: 'Paused by you',
    resume: 'Let agent continue',
    finishedThisWeekTitle: 'Finished this week',
    /** `{n}` is replaced by the number of hidden rows. */
    welcome: 'Welcome to Overdeck.',
    firstProjectTitle: 'Add your first project',
    firstProjectBody: 'A project is a code folder or a GitHub repo. Agents work inside it, on their own branch, so your checkout stays untouched.',
    addProject: 'Add a project',
    cloneFromGitHub: 'Clone from GitHub',
    thingsToTryTitle: 'Things to try',
    starters: [
      'Explain how this project is organised',
      'Find and fix a failing test',
      'Plan a small feature with me first',
    ] as const,
    emptySheet: 'Work you start shows up here: what needs you first, then what is running, then what finished.',
  },
  issue: {
    readReport: 'Read the report',
    // PAN-3090 — narrative feed.
    taskStartedPrefix: 'Task started · told to ',
    rawPromptDisclosure: 'See the full instructions it was given',
    readMore: 'Read more',
    showLess: 'Show less',
    sentToAgent: 'Sent to the agent',
    // PAN-3090 follow-up — a question with no written-out choices (detected
    // from the agent's screen rather than asked through a form) shows the
    // terminal tail so the operator can see what the decision actually is.
    screenExcerptLabel: "Here's what it's showing on its screen:",
    // PAN-7797 — the issue's tabs in Overdeck's browser.
    browserTabsTitle: 'Open browser tabs',
    browserTabLabel: 'Browser tab',
  },
  setup: {
    title: 'Get set up',
    subtitle: 'A few things make Overdeck work best. Nothing here stops you from starting.',
    setUp: 'Set up',
    recheck: 'Re-check',
    // PAN-6202 — the sign-in row follows the coding agent the default model runs on.
    signInDone: '{name} is signed in',
    signInTodo: 'Sign in to {name}',
    agentInstalled: '{name} is installed',
    // PAN-8321 — the card speaks of the Google account; the program keeps its name Antigravity.
    googleAccount: 'Continue with Google',
    googleAccountNote: 'May also work without paying. 18 or older, not in every country',
    googleDone: 'Signed in with Google',
    // PAN-8322 — the same for a ChatGPT account, on Windows; the program is Codex.
    chatGptAccount: 'Continue with ChatGPT',
    chatGptAccountNote: 'The account you use for ChatGPT',
    chatGptDone: 'You are signed in with ChatGPT',
    codingAgentReady: 'Coding agent ready: {names}',
    codingAgentNone: 'Agents need a coding agent. Install one to start agents; everything else works without one.',
    defaultAgentNotInstalled: 'Your default model needs {name}. Ready now: {names}',
    defaultAgentMissing: 'Default model needs {name}',
    switchAccount: 'Use {name}',
    switchAccountFailed: 'That did not work. Try again.',
    githubDone: 'GitHub is connected',
    githubTodo: 'Connect GitHub',
    agentsDone: 'Agents can start',
    agentsTodo: 'Finish setup so agents can start',
    terminalsDone: 'Plain terminals are ready',
    terminalsTodo: 'Install the terminal helper',
    dockerDone: 'Docker is running (optional)',
    dockerTodo: 'Docker (optional)',
    // PAN-6073 — shown only while agent isolation will be used.
    bubblewrapDone: 'The agent sandbox is installed',
    bubblewrapTodo: 'Install the agent sandbox (bubblewrap)',
    socatDone: 'The sandbox network helper is installed',
    socatTodo: 'Install the sandbox network helper (socat)',
    memoryPrefix: 'Free memory: ',
    memoryLow: 'New agents may wait for memory to free up.',
    // PAN-8103 — every step has one button, and no step asks for a command.
    install: 'Install',
    signIn: 'Sign in',
    openSettings: 'Open settings',
    openPage: 'Open its page',
    openDockerPage: "Open Docker's page",
    toolsTodo: 'Get the tools Overdeck needs',
    installing: 'Installing…',
    installFailed: 'The install did not finish: ',
    openFailed: 'The window did not open: ',
    waitingOffline: 'No network. Overdeck tries again by itself.',
    waitingLowData: 'This connection is metered. Overdeck continues by itself on another one.',
    tryAgain: 'Try again',
    asksForPassword: "This opens a window that asks for your computer's password.",
    reasonPlatform: 'Overdeck cannot install this on this operating system.',
    // PAN-6033 — the quiet strip at the bottom of Home once setup passes.
    setUpDone: 'Set up',
    setUpAnywhere: 'Set up Anywhere',
    dockerMissing: 'Docker is not installed',
    terminalsMissing: 'The terminal helper is not installed',
  },
} as const;

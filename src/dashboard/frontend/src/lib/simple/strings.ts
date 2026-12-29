/**
 * PAN-2908 · C-SIMPLE §3.1.6 — simple-mode string catalog + banned-words lint.
 *
 * Simple-mode UI copy must live in this catalog (or in userFacingState.ts) and
 * must not contain internal jargon. The lint test
 * (src/lib/__tests__/simple-foundations.test.ts) scans both this catalog and
 * the simple components' source. Internal terms belong to Advanced mode only.
 */
import { PLANNED_NOT_STARTED } from '../issueStateWords';

/** Internal jargon that must never appear in simple-mode user-facing strings. */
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
 * Simple-mode chrome strings (section titles, hints, empty states).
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
    resume: 'Resume',
    finishedThisWeekTitle: 'Finished this week',
    /** `{n}` is replaced by the number of hidden rows. */
    showMore: 'Show {n} more',
    showFewer: 'Show fewer',
    allowOnce: 'Allow once',
    fixThem: 'Tell it to fix them',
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
    backToMyWork: '← My work',
    composerPlaceholder: 'Say something to the agent… (steer it, correct it, ask why)',
    composerWakes: 'It is not running right now. A message wakes it up.',
    messageLabel: 'Message to the agent',
    answerLabel: 'Your answer',
    readReport: 'Read the report',
    notFoundTitle: "Can't find that task",
    notFoundSub: 'It may have moved, or it was removed.',
    loadingTitle: 'Loading…',
    loadingSub: 'Overdeck is getting this task.',
    noAnswerTitle: 'Overdeck does not answer',
    noAnswerSub: 'This page fills in by itself when it answers again.',
    backButton: 'Back to My work',
    composerHint: 'Talking to it never interrupts the work — it reads you between tasks.',
    answerPlaceholder: 'Type your answer…',
    answerHint: 'One sentence is enough. It continues immediately after you answer.',
    whatHappened: 'What happened',
    advancedDisclosure: 'Advanced — the machinery behind this task',
    getHelp: 'Get help',
    steps: ['Started', 'Writing code', 'Checking', 'Ready'] as const,
    // PAN-3090 — narrative feed + rich question card.
    feedTitle: "What it's doing",
    waitingOnYou: 'waiting on you',
    taskStartedPrefix: 'Task started · told to ',
    rawPromptDisclosure: 'See the full instructions it was given',
    readMore: 'Read more',
    showLess: 'Show less',
    pausedWaiting: 'Paused — waiting for your answer',
    pausedToStart: 'Paused — waiting for you to start the work',
    sentToAgent: 'Sent to the agent',
    questionTitle: 'It has a question for you',
    // PAN-3090 follow-up — a question with no written-out choices (detected
    // from the agent's screen rather than asked through a form) shows the
    // terminal tail so the operator can see what the decision actually is.
    screenExcerptLabel: "Here's what it's showing on its screen:",
    // PAN-6014 — a permission prompt is answered in the agent's terminal.
    permissionTitle: 'It needs your permission to continue',
    permissionSub: 'It is waiting on a permission prompt. Read it and answer it in its terminal.',
    permissionOpen: 'Answer in the terminal',
    questionAskedPrefix: 'Asked ',
    questionPauseSuffix: 'work pauses until you answer — everything else keeps going',
    questionAnswerPlaceholder: 'Or type your own answer…',
    answerSend: 'Send answer',
    questionOptionsHint: 'Pick an option or write one sentence — it continues as soon as you answer.',
    answerSentTitle: 'Answer sent',
    answerSentSub: "It's reading your answer and getting back to work.",
    liveLabel: 'live',
    readyLiveRow: 'All checks passed — ready when you are',
    // PAN-7797 — the issue's tabs in Overdeck's browser.
    browserTabsTitle: 'Open browser tabs',
    browserTabLabel: 'Browser tab',
  },
  mode: {
    simple: 'Simple',
    advanced: 'Advanced',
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
    codingAgentReady: 'Coding agent ready: {names}',
    codingAgentNone: 'Agents need a coding agent. Install one to start agents; everything else works without one.',
    defaultAgentNotInstalled: 'Your default model needs {name}. Ready now: {names}',
    defaultAgentMissing: 'Default model needs {name}',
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
    runThis: 'Run this in a terminal, then re-check:',
    // PAN-6557 — Set up installs what it can; a row that shows a command says why.
    installing: 'Installing…',
    installFailed: 'The install did not finish: ',
    tryAgain: 'Try again',
    runInstead: 'You can also run this in a terminal, then re-check:',
    reasonSignIn: 'You sign in with your own account, so Overdeck cannot do this step for you.',
    reasonChooseAgent:
      'Which coding agent to use is your choice, and each one needs your own account, so Overdeck does not pick one for you.',
    reasonNeedsAdmin:
      "This comes from your system's package manager, which needs an administrator password. The dashboard cannot ask for one.",
    reasonNeedsHomebrew:
      'Overdeck installs this with Homebrew, which is not available here. Installing Homebrew needs your password.',
    reasonDockerDesktop: 'Docker Desktop has its own installer, and you accept its terms when you open it.',
    reasonPlatform: 'Overdeck cannot install this on this operating system.',
    reasonUnknown: 'Overdeck could not check whether it can install this itself.',
    // PAN-6033 — the quiet strip at the bottom of Home once setup passes.
    setUpDone: 'Set up',
    setUpAnywhere: 'Set up Anywhere',
    dockerMissing: 'Docker is not installed',
    terminalsMissing: 'The terminal helper is not installed',
  },
} as const;

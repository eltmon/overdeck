import type { SetUpAction } from './SetUpRow';

/** The one button of a missing tool, by its id in the prerequisite catalog (PAN-8103). */
const install = (target: Extract<SetUpAction, { kind: 'install' }>['target'], button: 'install' | 'setUp' = 'install'): SetUpAction =>
  ({ kind: 'install', target, button });
const page = (url: string): SetUpAction => ({ kind: 'page', url, button: 'openPage' });

const TOOL_ACTIONS: Readonly<Record<string, SetUpAction>> = {
  node: install('tools'),
  git: install('tools'),
  jq: install('tools'),
  tmux: install('tmux'),
  herdr: install('herdr', 'setUp'),
  gh: install('gh'),
  claude: install('claude'),
  codex: install('codex'),
  pi: install('pi'),
  opencode: install('opencode'),
  docker: { kind: 'page', url: 'https://docs.docker.com/get-docker/', button: 'openDockerPage' },
  // Overdeck does not install these; each has an installer of its own.
  bun: page('https://bun.sh/docs/installation'),
  grok: page('https://x.ai/cli'),
  agy: page('https://antigravity.google/'),
  kimi: page('https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html'),
  muse: page('https://dev.meta.ai/docs/muse-code'),
  omp: page('https://github.com/can1357/oh-my-pi'),
  'prime-agent': page('https://www.npmjs.com/package/prime-agent'),
};

export function toolAction(prerequisiteId: string): SetUpAction | undefined {
  return TOOL_ACTIONS[prerequisiteId];
}

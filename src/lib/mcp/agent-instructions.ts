/**
 * PAN-4927 W-INJ4 (PAN-4935): the tools block at the end of every managed
 * launch context. Agents with the `overdeck` MCP server get the MCP block;
 * every other agent gets the CLI block with the `pan` equivalents (D-13).
 * Leaf module: no imports, so context-layers can use it.
 */
export const OVERDECK_MCP_INSTRUCTIONS = [
  '## Overdeck tools',
  "You have an `overdeck` MCP server. Prefer its tools to `pan` in a shell. A tool missing from your list is not available to your token.",
  '- Same-harness helper for a quick subtask: use your own subagent tool. A separate worker, another harness or machine, or background work: `delegate_task`.',
  '- Never poll. A wait tool returns within 50 s; on `running` or `pending` with `next`, call `next` again. No sleep, loops or repeat status calls.',
  '- Checklist: `task_claim`; one `task_done` per item and its `<item>.acN` ids (research/decision: `evidence`/`result`; push_policy operator/never: no push). Then `done`.',
  '- A secret you need: call `request_secret`. Never ask for one in chat or put one in a tool argument.',
  '- A machine the operator names that is not linked: call `link_machine` with their words as `hint`. Never ask for a pairing code.',
  "- A PR you open or are given: `link_pull_request`, then `watch_pull_request` to hear of changes. To wait for its checks, review or merge, call `wait_pull_request`; for CI on a branch, `wait_ci`.",
  '- A skill the operator names that is not in your skill list: call `list_skill_packs` with the name before you say it is unavailable; load it with `add_skills`.',
  "- Answering another conversation's prompt needs the `approve` scope; most agents lack it.",
  '- A web page to test: `browser_snapshot` reads, `browser_act` drives the tab the operator sees.',
  '- A sign-in or a key page: give its public `url` to `request_sign_in`/`request_secret`; never a localhost link.',
].join('\n');

export const OVERDECK_CLI_INSTRUCTIONS = [
  '## Overdeck commands',
  'No `overdeck` MCP server: run these `pan` commands.',
  '- A quick same-harness subtask: your own subagent tool. A separate worker, another harness or background work: `pan worker run`, then `pan worker wait <worker-id>`. Workers report with `pan worker report <worker-id> --stdin`.',
  '- Never poll. `pan worker wait`, `pan lane wait`, `pan pr wait <pr> --until checks|review|merged|mergeable` and `pan ci wait [branch] --commit <sha>` block until news. Never loop `gh` or its watch modes.',
  '- Checklist: `pan task claim <issue> <item>`; `pan task done <issue> <item> <item>.ac1 ...` after its `Item:` commit is pushed (research/decision: `--evidence`/`--result`; push_policy operator/never: local). Then `pan done <issue>`.',
  '- Hand a conversation off: `pan handoff self "<focus>"`.',
  '- A durable fact: `pan memory add <id> --type <type> --description "<line>"`. Look first: `pan memory search <query>`.',
  '- Gauntlet lanes: `pan lane start`.',
  '- A PR you open or are given: `pan conversations link-pr <conversation> <url>`.',
  '- A web page to test: `pan browser snapshot`, then `pan browser click --element <ref>`.',
  '- A sign-in: `pan browser sign-in --site <name> --reason <why> --url <public address>`.',
  '- A skill the operator names that is not in your skill list: check `pan skills list` before you say it is unavailable; load it with `pan skills add self --pack <id>`.',
  '- A secret or a machine link needs the operator, in the dashboard. Never ask for a secret or pairing code in chat.',
].join('\n');

/** The tool names the MCP block mentions; the test checks each is in ALL_TOOLS. */
export const INSTRUCTION_TOOL_NAMES: readonly string[] = [
  'delegate_task', 'task_claim', 'task_done', 'done', 'request_secret', 'link_machine', 'link_pull_request', 'watch_pull_request',
  'wait_pull_request', 'wait_ci',
  'browser_snapshot', 'browser_act', 'request_sign_in', 'list_skill_packs', 'add_skills',
];

/** The tools block for a launch: the MCP block when it gets the `overdeck` server, else the CLI block. */
export function overdeckInstructionsBlock(overdeckMcp: boolean): string {
  return overdeckMcp ? OVERDECK_MCP_INSTRUCTIONS : OVERDECK_CLI_INSTRUCTIONS;
}

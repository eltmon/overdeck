/**
 * `pan triggers` — manage webhook triggers (PAN-4648).
 *
 *   pan triggers add <name> (--conversation <name-or-id> | --project <key> | --jira-project <key> | --bot-rule <id>) [--inbox] [options]
 *   pan triggers list [--json]
 *   pan triggers remove <id>
 *   pan triggers set-secret <id> [--secret <value>]
 *   pan triggers rotate-url <id> [--json]
 *
 * Every verb uses the trigger store (`~/.overdeck/triggers.json`) directly, so
 * it works with the dashboard down; the delivery route reads the file on every
 * event, so a change applies to the next event. `add` prints the URL secret
 * once, and names the setting that opens `/hooks` to the internet. No verb
 * prints a signing secret except a generated one, once, from `add`. See
 * configuration/triggers.mdx.
 *
 * `add --inbox` (PAN-2356) goes through the running dashboard instead, because only the dashboard
 * holds the overdeck.ai directory socket that creates the inbox; it prints the inbox URL in place
 * of the Funnel lines.
 *
 * `add --jira-project` (PAN-6508) creates a Jira trigger: adding the start label to a Jira issue
 * starts it, and `/overdeck` comments stop, steer or answer it. `--allow` (repeatable, default
 * `me`) names the Jira users who may act. `add` prints the two Jira automation rules to paste
 * into Jira with the real URL, and warns when the Jira token's owner is allowed (D-18).
 *
 * `add --bot-rule` (PAN-8192) gives a rule of a managed bot its webhook address. The rule holds the task
 * and the limits, so it takes no prompt. `rotate-url` gives any trigger a new address and ends the old one.
 *
 * `src/cli/index.ts` imports this module at startup to register the verbs, so
 * it imports only Commander types and chalk statically. Everything else loads
 * inside each handler.
 */
import chalk from 'chalk';
import type { Command } from 'commander';

const DOCS_PAGE = 'configuration/triggers.mdx';

export interface TriggersAddOptions {
  conversation?: string;
  project?: string;
  jiraProject?: string;
  botRule?: string;
  startLabel?: string;
  allow?: string[];
  prompt?: string;
  promptFile?: string;
  verify?: string;
  signingSecret?: string;
  model?: string;
  harness?: string;
  effort?: string;
  inbox?: boolean;
  json?: boolean;
}

async function fail(message: string): Promise<never> {
  console.error(chalk.red(message));
  const { exitCli } = await import('../exit.js');
  return exitCli(1);
}

async function readTemplate(options: TriggersAddOptions): Promise<string | null> {
  if (options.prompt !== undefined && options.promptFile !== undefined) return fail('Pass --prompt or --prompt-file, not both.');
  if (options.promptFile !== undefined) {
    const { readFile } = await import('node:fs/promises');
    try {
      return await readFile(options.promptFile, 'utf8');
    } catch (error) {
      return fail(`Cannot read ${options.promptFile}: ${(error as Error).message}`);
    }
  }
  return options.prompt ?? null;
}

type JiraRule = { name: string; trigger: string; condition: string; url: string; body: string };

/** The two Jira automation rules, ready to paste (PAN-6508 section 7). */
function printJiraRules(rules: readonly JiraRule[]): void {
  console.log('\nIn the Jira project, create two automation rules. Each uses the action "Send web request":');
  console.log(`  POST ${rules[0]?.url ?? ''}`);
  console.log('  header Content-Type: application/json, web request body "Custom data". Mark the URL as hidden where Jira offers it.');
  rules.forEach((rule, index) => {
    console.log(`\n  ${index + 1}. ${rule.name}`);
    console.log(`     Trigger:   ${rule.trigger}`);
    console.log(`     Condition: ${rule.condition}`);
    console.log(`     Body:      ${rule.body}`);
  });
}

/** D-18: anything that comments with the token owner's account acts as that person. */
function printTokenOwnerWarning(): void {
  console.log(chalk.yellow(
    "\nWarning: the Jira token's owner is allowed to act. Anything that comments with that Jira account, " +
    "an agent with Jira tools included, then acts as that person and can answer the agent's own question. " +
    'Use a separate Jira account for Overdeck and leave it off --allow when that matters.',
  ));
}

export async function runTriggersAdd(name: string, options: TriggersAddOptions): Promise<void> {
  const targets = [options.conversation, options.project, options.jiraProject, options.botRule].filter((value) => value !== undefined);
  if (targets.length !== 1) {
    return fail('Pass exactly one of --conversation <name-or-id>, --project <key>, --jira-project <key> or --bot-rule <id>.');
  }
  const template = await readTemplate(options);
  const setup = await import('../../lib/triggers/setup.js');
  const requested = options.conversation !== undefined
    ? { kind: 'conversation', conversation: options.conversation }
    : options.jiraProject !== undefined
      ? { kind: 'jira', projectKey: options.jiraProject, startLabel: options.startLabel, allow: options.allow }
      : options.botRule !== undefined
        ? { kind: 'bot-rule', ruleId: options.botRule }
        : { kind: 'project', projectKey: options.project, model: options.model, harness: options.harness, effort: options.effort };
  const resolved = await setup.resolveTriggerTarget(requested, options.verify);
  if (!resolved.ok) return fail(resolved.error);
  const jira = resolved.target.kind === 'jira' ? resolved.target : null;
  if (options.inbox) {
    return addWithInbox(name, requested, template, options, jira ? { startLabel: jira.startLabel, tokenOwnerAllowed: resolved.tokenOwnerAllowed } : null);
  }

  const { createTrigger } = await import('../../lib/triggers/store.js');
  let created: Awaited<ReturnType<typeof createTrigger>>;
  try {
    created = await createTrigger({
      name,
      target: resolved.target,
      template,
      verify: (options.verify ?? 'none') as 'none' | 'github' | 'stripe',
      signingSecret: options.signingSecret ?? null,
    });
  } catch (error) {
    return fail((error as Error).message);
  }

  const { readSavedTrustedOriginsSync } = await import('../../lib/remote-access/trusted-origins.js');
  const { trigger, hookPath, generatedSigningSecret } = created;
  const baseUrl = setup.triggerFunnelBaseUrl(readSavedTrustedOriginsSync());
  const localUrl = `http://127.0.0.1:${setup.triggerDashboardPort()}${hookPath}`;
  const funnelCommand = setup.triggerFunnelCommand();
  const jiraRules = jira ? setup.jiraAutomationRules(jira, `${baseUrl ?? setup.TRIGGER_FUNNEL_PLACEHOLDER_BASE}${hookPath}`) : null;
  if (options.json) {
    const url = baseUrl ? `${baseUrl}${hookPath}` : null;
    console.log(JSON.stringify({ trigger, hookPath, url, localUrl, funnelCommand, generatedSigningSecret, ...(jiraRules ? { jiraRules } : {}) }));
    return;
  }
  console.log(`Created trigger ${trigger.id} ("${trigger.name}")`);
  console.log(`  hook path:  ${hookPath}`);
  console.log(`  local test: ${localUrl}`);
  console.log(`  Funnel URL: ${baseUrl ?? setup.TRIGGER_FUNNEL_PLACEHOLDER_BASE}${hookPath}`);
  if (generatedSigningSecret) {
    console.log(`  signing secret (paste into the GitHub webhook form): ${generatedSigningSecret}`);
  }
  if (trigger.verify === 'stripe' && !trigger.signingSecretSet) {
    console.log(`  Stripe: run \`pan triggers set-secret ${trigger.id}\` with the endpoint's whsec_ secret before events can arrive.`);
  }
  if (jiraRules) printJiraRules(jiraRules);
  if (jira && resolved.tokenOwnerAllowed) printTokenOwnerWarning();
  console.log('\nTo let events in, press Open to the internet in Settings → Anywhere → Triggers.');
  console.log('\nThe URL is shown once. Save it now.');
}

/** `add --inbox`: create through the dashboard, which asks the directory for the inbox. */
async function addWithInbox(
  name: string,
  target: Record<string, unknown>,
  template: string | null,
  options: TriggersAddOptions,
  jira: { startLabel: string; tokenOwnerAllowed: boolean } | null,
): Promise<void> {
  const { callDashboard, errorText, isDashboardUnreachable } = await import('./dashboard-call.js');
  let response: Response;
  try {
    response = await callDashboard('/api/triggers', {
      method: 'POST',
      body: { name, target, template, verify: options.verify ?? 'none', signingSecret: options.signingSecret ?? null, inbox: true },
    });
  } catch (error) {
    if (isDashboardUnreachable(error)) return fail('--inbox needs the running dashboard. Start it with pan up, then retry.');
    throw error;
  }
  if (!response.ok) return fail(`Could not create the trigger with an inbox: ${await errorText(response)}`);
  const created = (await response.json()) as {
    trigger: { id: string; name: string; verify: string; signingSecretSet: boolean };
    hookPath: string;
    inboxUrl: string;
    generatedSigningSecret: string | null;
  };
  const { jiraAutomationRules } = await import('../../lib/triggers/setup.js');
  const jiraRules = jira ? jiraAutomationRules(jira, created.inboxUrl) : null;
  if (options.json) {
    console.log(JSON.stringify(jiraRules ? { ...created, jiraRules } : created));
    return;
  }
  const { trigger, inboxUrl, generatedSigningSecret } = created;
  console.log(`Created trigger ${trigger.id} ("${trigger.name}") with an overdeck.ai inbox`);
  console.log(`  inbox URL:  ${inboxUrl}`);
  if (generatedSigningSecret) {
    console.log(`  signing secret (paste into the GitHub webhook form): ${generatedSigningSecret}`);
  }
  if (trigger.verify === 'stripe' && !trigger.signingSecretSet) {
    console.log(`  Stripe: run \`pan triggers set-secret ${trigger.id}\` with the endpoint's whsec_ secret before events can arrive.`);
  }
  if (jiraRules) printJiraRules(jiraRules);
  if (jira?.tokenOwnerAllowed) printTokenOwnerWarning();
  console.log('\nThe inbox holds events for 24 hours while this machine is offline. The URL is shown once. Save it now.');
}

function targetText(target: { kind: string; conversation?: string; projectKey?: string; startLabel?: string; allowedActors?: unknown[]; ruleId?: string }): string {
  if (target.kind === 'bot-rule') return `bot rule ${target.ruleId}`;
  if (target.kind === 'bot-apps') return 'apps of the bots (Composio)';
  if (target.kind === 'conversation') return `conversation ${target.conversation}`;
  if (target.kind === 'jira') {
    const people = target.allowedActors?.length ?? 0;
    return `jira ${target.projectKey} (label ${target.startLabel}, ${people} ${people === 1 ? 'person' : 'people'})`;
  }
  return `project ${target.projectKey}`;
}

/** Commander collector for a repeatable option. */
function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

export async function runTriggersList(options: { json?: boolean }): Promise<void> {
  const { listPublicTriggers } = await import('../../lib/triggers/store.js');
  let triggers: Awaited<ReturnType<typeof listPublicTriggers>>;
  try {
    triggers = await listPublicTriggers();
  } catch (error) {
    return fail((error as Error).message);
  }
  if (options.json) {
    console.log(JSON.stringify(triggers));
    return;
  }
  if (triggers.length === 0) {
    console.log('No triggers. Create one with `pan triggers add`.');
    return;
  }
  const header = ['ID', 'NAME', 'TARGET', 'VERIFY', 'SIGNING SECRET', 'CREATED'];
  const rows = triggers.map((t) => [
    t.id,
    t.name,
    targetText(t.target),
    t.verify,
    t.verify === 'none' ? '-' : t.signingSecretSet ? 'secret set' : 'secret not set',
    t.createdAt,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  console.log(chalk.bold(line(header)));
  for (const row of rows) console.log(line(row));
}

export async function runTriggersRemove(id: string): Promise<void> {
  const { removeTrigger } = await import('../../lib/triggers/store.js');
  let removed: boolean;
  try {
    removed = await removeTrigger(id);
  } catch (error) {
    return fail((error as Error).message);
  }
  if (!removed) return fail(`No trigger with id ${id}.`);
  console.log(`Removed trigger ${id}. Its URL now answers 404.`);
}

export async function runTriggersRotateUrl(id: string, options: { json?: boolean }): Promise<void> {
  const { rotateTriggerUrlSecret } = await import('../../lib/triggers/store.js');
  let rotated: Awaited<ReturnType<typeof rotateTriggerUrlSecret>>;
  try {
    rotated = await rotateTriggerUrlSecret(id);
  } catch (error) {
    return fail((error as Error).message);
  }
  if (!rotated) return fail(`No trigger with id ${id}.`);
  const setup = await import('../../lib/triggers/setup.js');
  const { readSavedTrustedOriginsSync } = await import('../../lib/remote-access/trusted-origins.js');
  const { trigger, hookPath } = rotated;
  const baseUrl = setup.triggerFunnelBaseUrl(readSavedTrustedOriginsSync());
  if (options.json) {
    console.log(JSON.stringify({ trigger, hookPath, url: baseUrl ? `${baseUrl}${hookPath}` : null }));
    return;
  }
  console.log(`Trigger ${id} has a new address. The old one now answers 404.`);
  console.log(`  Funnel URL: ${baseUrl ?? setup.TRIGGER_FUNNEL_PLACEHOLDER_BASE}${hookPath}`);
  if (trigger.inbox) console.log('  Its overdeck.ai inbox keeps its own address. To change that one, remove the trigger and add it again.');
  console.log('\nThe URL is shown once. Save it now.');
}

/** First line of stdin, without its line ending. */
async function readStdinLine(): Promise<string> {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of rl) return line;
    return '';
  } finally {
    rl.close();
  }
}

export async function runTriggersSetSecret(
  id: string,
  options: { secret?: string },
  readLine: () => Promise<string> = readStdinLine,
): Promise<void> {
  if (options.secret === undefined && process.stdin.isTTY) console.error('Paste the signing secret, then press Enter:');
  const secret = (options.secret ?? (await readLine())).trim();
  if (!secret) return fail('No signing secret given.');
  const { setTriggerSigningSecret } = await import('../../lib/triggers/store.js');
  let updated: Awaited<ReturnType<typeof setTriggerSigningSecret>>;
  try {
    updated = await setTriggerSigningSecret(id, secret);
  } catch (error) {
    return fail((error as Error).message);
  }
  if (!updated) return fail(`No trigger with id ${id}.`);
  console.log(`Set the signing secret for trigger ${id}.`);
}

export function registerTriggersCommands(program: Command): void {
  const triggers = program
    .command('triggers')
    .description(`Manage webhook triggers that message or start conversations, or run Jira issues (see ${DOCS_PAGE})`);
  triggers
    .command('add <name>')
    .description('Create a trigger and print its secret URL once')
    .option('--conversation <name-or-id>', 'Send each event as a message to this conversation')
    .option('--project <key>', 'Start a new conversation in this project for each event')
    .option('--jira-project <key>', 'Run Jira issues of this project from Jira automation rules (label to start, /overdeck comments)')
    .option('--bot-rule <id>', 'Start this rule of a managed bot for each event (see pan bot rule add --on webhook)')
    .option('--start-label <label>', 'Jira label that starts an issue (with --jira-project; default overdeck)')
    .option('--allow <who>', 'Jira user who may act: me, an account id, a name or an email (repeatable; default me)', collect)
    .option('--prompt <text>', 'Prompt template placed before the event (required for --project)')
    .option('--prompt-file <path>', 'Read the prompt template from a file')
    .option('--verify <kind>', 'Signature check: none, github or stripe', 'none')
    .option('--signing-secret <value>', 'HMAC signing secret (github generates one when omitted)')
    .option('--model <id>', 'Model for conversations a project trigger starts')
    .option('--harness <name>', 'Harness for conversations a project trigger starts')
    .option('--effort <level>', 'Reasoning effort for conversations a project trigger starts')
    .option('--inbox', 'Hold events while this machine is offline in an overdeck.ai inbox (Anywhere plan; needs the dashboard)')
    .option('--json', 'Print { trigger, hookPath, url, localUrl, funnelCommand, generatedSigningSecret, jiraRules? } as JSON')
    .action((name: string, options: TriggersAddOptions) => runTriggersAdd(name, options));
  triggers
    .command('list')
    .description('List triggers with their targets and verification; never prints secrets')
    .option('--json', 'Print the triggers as JSON')
    .action((options: { json?: boolean }) => runTriggersList(options));
  triggers
    .command('remove <id>')
    .description('Remove a trigger; its URL answers 404 at once')
    .action((id: string) => runTriggersRemove(id));
  triggers
    .command('rotate-url <id>')
    .description('Give a trigger a new secret URL, printed once; the old one answers 404 at once')
    .option('--json', 'Print { trigger, hookPath, url } as JSON')
    .action((id: string, options: { json?: boolean }) => runTriggersRotateUrl(id, options));
  triggers
    .command('set-secret <id>')
    .description('Set the signing secret of a github or stripe trigger (reads one line from stdin without --secret)')
    .option('--secret <value>', 'The signing secret')
    .action((id: string, options: { secret?: string }) => runTriggersSetSecret(id, options));
}

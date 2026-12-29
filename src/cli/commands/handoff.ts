import { exitCli } from '../exit.js';
import chalk from 'chalk';
import { existsSync } from 'fs';
import { resolveCurrentConversation } from '../../lib/conversations/current.js';
import { parseIssueId } from '../../lib/issue-id.js';
import { forkConversationViaServer, ForkServerError, isForkResultInProgress, type HandoffAuthorAnswer } from './fork-client.js';
import { resolveSessionFile } from '../../lib/overdeck/conversation-reads.js';
import { resolveConversation } from './handoff-shared.js';

interface HandoffOptions {
  model?: string;
  effort?: string;
  harness?: string;
  cwd?: string;
  project?: string;
  issue?: string;
  role?: string;
  author?: string;
  authorModel?: string;
  authorHarness?: string;
  title?: string;
  allowPrimary?: boolean;
  skill?: string[];
  pack?: string[];
  group?: string[];
  hold?: boolean;
  fresh?: boolean;
}

const SELF_REFS = new Set(['self', '.', 'current', 'me']);
/** Why the server chose the author model (PAN-7121). */
const AUTHOR_MODEL_REASON: Record<HandoffAuthorAnswer['from'], string> = {
  request: '--author-model',
  setting: 'conversations.handoff_author_model',
  'source-conversation': "the source conversation's model; set conversations.handoff_author_model or pass --author-model to change it",
};
const HANDOFF_ROLES = ['conversation', 'work', 'review', 'test', 'plan'] as const;
type HandoffRole = typeof HANDOFF_ROLES[number];
const isHandoffRole = (value: string): value is HandoffRole => (HANDOFF_ROLES as readonly string[]).includes(value);

function looksLikeBareFocusText(convRef: string, focusArgs: string[]): boolean {
  return focusArgs.length > 0 || /\s/.test(convRef) || /[.!?]/.test(convRef) || /^[A-Z]/.test(convRef);
}

function printIgnoredHarnessNotice(flag: '--harness' | '--author-harness', harness: string | undefined): void {
  if (harness === undefined) return;
  console.log(chalk.yellow(`${flag} is provider-default-only (PAN-1984); ignoring "${harness}".`));
}

/**
 * PAN-5464: `--group` adds each cached member pack of a pack group to `--pack`, without duplicates.
 * A member that is not added, or added but not cached, is skipped with the command that fixes it;
 * an unknown group returns null.
 * A pack of npm packages that the project of `cwd` has not confirmed is skipped too (PAN-7837).
 */
async function expandPackGroups(groups: readonly string[], packs: readonly string[], cwd: string): Promise<string[] | null> {
  const [{ resolvePackGroup, PackGroupError }, { listPackCatalog }, { resolveLaunchScope }] = await Promise.all([
    import('../../lib/skill-packs/groups.js'),
    import('../../lib/skill-overrides/catalog.js'),
    import('../../lib/skill-overrides/launch-scope.js'),
  ]);
  const { projectKey } = await resolveLaunchScope({ cwd });
  const catalog = new Map((await listPackCatalog({ projectKey })).map((pack) => [pack.id, pack]));
  const merged = [...packs];
  for (const group of groups) {
    let members: readonly string[];
    try {
      members = await resolvePackGroup(group);
    } catch (error) {
      if (!(error instanceof PackGroupError)) throw error;
      console.log(chalk.red(error.message));
      return null;
    }
    for (const id of members) {
      const entry = catalog.get(id);
      if (!entry) {
        console.log(chalk.yellow(`skipped ${id}: not added (pan skills pack add --group ${group})`));
      } else if (entry.confirmed?.length === 0) {
        console.log(chalk.yellow(`skipped ${id}: not confirmed for this project (pan skills pack add ${id} --project ${projectKey ?? '<key>'})`));
      } else if (!entry.cached) {
        console.log(chalk.yellow(`skipped ${id}: not cached (pan skills pack sync ${id})`));
      } else if (!merged.includes(id)) {
        merged.push(id);
      }
    }
  }
  return merged;
}

export async function handoffCommand(
  convRef: string | undefined,
  focusArgs: string[],
  options: HandoffOptions,
): Promise<void> {
  // D11 fallback: `start` is not a Commander subcommand (a real one made
  // agent-text-cli-verbs.test.ts treat every other handoff conv ref, e.g.
  // "self"/"source-conv", as an unregistered subcommand attempt). Intercept
  // it here instead.
  if (convRef === 'start') {
    const target = focusArgs[0];
    if (!target) {
      console.log(chalk.yellow('Usage: pan handoff start <conv>'));
      return exitCli(1);
    }
    const { handoffStartCommand } = await import('./handoff-start.js');
    return handoffStartCommand(target);
  }

  // Self-detect when no conversation is given (or an explicit self-ref). This is
  // the deterministic answer to "hand off the conversation I'm in" — it replaces
  // the old scan-and-guess pattern that picked the wrong source (PAN-1520).
  const wantsSelf = convRef === undefined || SELF_REFS.has(convRef.toLowerCase());
  const conv = wantsSelf ? await resolveCurrentConversation() : resolveConversation(convRef);
  if (!conv) {
    if (wantsSelf) {
      console.log(chalk.yellow('Could not determine the current conversation.'));
      console.log(chalk.gray('  `pan handoff` with no <conv> only works from inside a conversation session.'));
      console.log(chalk.gray('  Pass an explicit conversation id or name, e.g. `pan handoff 371`.'));
    } else {
      console.log(chalk.yellow(`Conversation not found: ${convRef}`));
      if (looksLikeBareFocusText(convRef, focusArgs)) {
        const focusPreview = [convRef, ...focusArgs].join(' ').trim();
        console.log(chalk.gray('  If that was focus text for the current conversation, pass `self` before it:'));
        console.log(chalk.gray(`  pan handoff self "${focusPreview}"`));
      }
    }
    return exitCli(1);
  }

  // Every harness, not just claude-code: a kimi-code/codex/pi conversation has no
  // claudeSessionId, so the old claude-only sessionFilePath() lookup refused to
  // hand off from one. resolveSessionFile is the shared per-harness resolver.
  // PAN-4565 D2: a --fresh start never reads the source transcript, so it never
  // needs one to exist.
  if (!options.fresh) {
    const sessionFile = await resolveSessionFile(conv);
    if (!sessionFile || !existsSync(sessionFile)) {
      console.log(chalk.yellow(`No session file found for conversation ${conv.name}`));
      return exitCli(1);
    }
  }

  const focus = focusArgs.join(' ').trim() || undefined;
  // PAN-3737: sanity ceiling only — must match parseSummaryForkFocus on the server.
  const FOCUS_MAX_CHARS = 10_000;
  if (focus && focus.length > FOCUS_MAX_CHARS) {
    console.log(chalk.yellow(`Focus is ${focus.length} characters — the limit is ${FOCUS_MAX_CHARS}. No conversation was created.`));
    console.log(chalk.gray('  Put the full brief in a file in the target cwd and point a short focus at it,'));
    console.log(chalk.gray('  e.g. "Read .pan/handoff-brief.md FIRST and follow it exactly. <one-line goal>".'));
    return exitCli(1);
  }
  printIgnoredHarnessNotice('--harness', options.harness);
  printIgnoredHarnessNotice('--author-harness', options.authorHarness);
  const author = options.author === 'source' ? 'source' : 'external';
  if (options.author !== undefined && options.author !== 'source' && options.author !== 'external') {
    console.log(chalk.yellow(`Invalid --author: ${options.author}. Expected source or external.`));
    return exitCli(1);
  }
  let issueId: string | undefined;
  if (options.issue !== undefined) {
    const parsed = parseIssueId(options.issue.trim());
    if (!parsed) {
      console.log(chalk.yellow(`Invalid --issue: ${options.issue}. Expected an issue ID like PAN-123.`));
      return exitCli(1);
    }
    issueId = parsed.raw;
  }
  const role = options.role?.trim();
  if (role !== undefined && !isHandoffRole(role)) {
    console.log(chalk.yellow(`Invalid --role: ${options.role}. Expected one of ${HANDOFF_ROLES.join(', ')}.`));
    return exitCli(1);
  }
  if (options.fresh && (options.author === 'source' || options.authorModel !== undefined)) {
    console.log(chalk.yellow('--fresh authors no handoff document; drop --author/--author-model'));
    return exitCli(1);
  }
  if (options.fresh && options.hold && !focus) {
    console.log(chalk.yellow('fresh with hold needs focus text: there is nothing to hold'));
    return exitCli(1);
  }
  let packs = options.pack;
  if (options.group?.length) {
    // The directory the server gives the new conversation: --cwd, the workspace of --issue, else the source's.
    const workspace = issueId ? (await import('../../lib/overdeck/issue-projects.js')).getIssueWorkspacePath(issueId) : null;
    const cwd = options.cwd ?? (workspace && existsSync(workspace) ? workspace : conv.cwd);
    const expanded = await expandPackGroups(options.group, packs ?? [], cwd);
    if (!expanded) return exitCli(1);
    packs = expanded;
  }
  if (options.fresh) {
    console.log(chalk.gray(`Starting a fresh conversation from the defaults of ${conv.name} (${conv.title || 'untitled'})`));
    console.log(chalk.gray('  No handoff document, no summary, no parent link.'));
  } else {
    console.log(chalk.gray(`Creating handoff from conversation: ${conv.name} (${conv.title || 'untitled'})`));
    console.log(chalk.gray(`  Author: ${author}${author === 'external' ? ` (model=${options.authorModel ?? 'from settings, else the source conversation'}, harness=provider-default)` : ' (in-source agent)'}`));
  }
  if (focus) {
    console.log(chalk.gray(`  Focus: ${focus}`));
  }
  const customTitle = options.title?.trim() || undefined;
  if (customTitle) {
    console.log(chalk.gray(`  Title: ${customTitle} (--title)`));
  }
  if (role) console.log(chalk.gray(`  Role: ${role}`));
  if (options.skill?.length) console.log(chalk.gray(`  Skills: ${options.skill.join(', ')}`));
  if (packs?.length) console.log(chalk.gray(`  Packs: ${packs.join(', ')}`));
  if (!options.fresh) {
    console.log(chalk.gray('  Authoring the handoff and spawning the session — this can take a minute…'));
  }

  // PAN-1568: route through the dashboard server, which authors the doc AND
  // spawns the tmux session. The old in-process path never spawned, so the
  // handoff was born dead.
  let newConv;
  try {
    newConv = await forkConversationViaServer(conv.name, {
      model: options.model,
      effort: options.effort,
      cwd: options.cwd,
      projectKey: options.project,
      issueId,
      ...(role ? { role } : {}),
      forkMode: 'handoff',
      focus,
      title: customTitle,
      ...(options.fresh ? {} : { handoffAuthor: author, handoffAuthorModel: options.authorModel }),
      allowPrimary: options.allowPrimary,
      skills: options.skill,
      packs,
      hold: options.hold,
      fresh: options.fresh,
      // PAN-6087: polling can take minutes and the command may be killed; a caller that
      // sees no id concludes it died and retries.
      onCreated: (created) => {
        console.log(chalk.gray(`  Created conversation ${created.id}: https://overdeck.localhost/conv/${created.id}`));
        console.log(chalk.gray('  Still in progress. Do not run the command again; wait, or watch that page.'));
      },
    });
  } catch (err) {
    if (err instanceof ForkServerError) {
      console.log(chalk.red(err.message));
      return exitCli(1);
    }
    throw err;
  }

  if (newConv.handoffAuthorModel) {
    console.log(chalk.gray(`  Author model: ${newConv.handoffAuthorModel.model} (${AUTHOR_MODEL_REASON[newConv.handoffAuthorModel.from]})`));
  }
  if (newConv.forkStatus === 'failed') {
    console.log(chalk.red(`Handoff failed: ${newConv.forkError ?? 'unknown error'}`));
    console.log(chalk.gray(newConv.removed
      ? '  No conversation was kept.'
      : `  Conv ID: ${newConv.id} (Dashboard: https://overdeck.localhost/conv/${newConv.id})`));
    return exitCli(1);
  }
  if (isForkResultInProgress(newConv)) {
    console.log(chalk.yellow(`Handoff is still in progress — watch https://overdeck.localhost/conv/${newConv.id}`));
    console.log(chalk.gray(`  Conv ID: ${newConv.id}`));
    console.log(chalk.gray(`  Session: ${newConv.tmuxSession}${newConv.sessionAlive ? ' (live)' : ''}`));
    return exitCli(1);
  }
  if (newConv.forkFallbackReason) {
    console.log(chalk.yellow(`Handoff fell back to summary fork: ${newConv.forkFallbackReason}`));
  }

  console.log(chalk.green(options.fresh
    ? `Started fresh conversation ${newConv.name} (no parent link)`
    : `Handoff forked conversation ${conv.name} → ${newConv.name}`));
  console.log(chalk.gray(`  Conv ID: ${newConv.id}`));
  console.log(chalk.gray(`  Session: ${newConv.tmuxSession}${newConv.sessionAlive ? ' (live)' : ''}`));
  console.log(chalk.gray(`  Model: ${newConv.model || 'default'}`));
  console.log(chalk.gray(`  Effort: ${newConv.effort || 'default'}`));
  console.log(chalk.gray(`  Harness: ${newConv.harness || 'claude-code'}`));
  if (newConv.projectKey) console.log(chalk.gray(`  Project: ${newConv.projectKey}`));
  console.log(chalk.gray(`  Issue: ${newConv.issueId ?? 'none'}${options.issue ? ' (from --issue)' : ''}`));
  if (newConv.handoffDocPath) {
    console.log(chalk.gray(`  Handoff doc: ${newConv.handoffDocPath}`));
  }
  console.log(chalk.gray(`  Dashboard: https://overdeck.localhost/conv/${newConv.id}`));
  if (options.hold) {
    console.log(chalk.yellow(`  Held: the kickoff was not sent. Press Send in the dashboard composer, or run: pan handoff start ${newConv.id}`));
  }
}

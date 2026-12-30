/**
 * No commit with text of a private ticket leaves this computer (PAN-8090).
 *
 * Every door that can publish the HEAD of a workspace asks here first, and so do the two that merge the target branch
 * into it, because with a merge on top the agent could not write the commit again. Checked are the commits that no
 * branch of `origin` has: a published one cannot be taken back, so a refusal would only stop the ticket.
 *
 * There is no setting for it. When the check cannot be made, nothing is published.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { splitProjectOf } from '../projects/issues-repo.js';
import { issueStaysLocal } from '../projects/stays-local.js';
import { findTicketText, readTicketFacts, TicketUnreadableError, type TicketFacts } from '../projects/ticket-text.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
/** GitHub takes no file above 100 MB. */
const MAX_BUFFER = 256 * 1024 * 1024;
const SHOWN_COMMITS = 5;

type Git = (...args: string[]) => Promise<string>;

/** Plans, status and transcripts. Curated memory is part of the code repository. */
const isPlanFile = (path: string): boolean => /^\.(?:pan|overdeck)\//.test(path) && !path.startsWith('.overdeck/memory/');

/** The lines a patch adds, as one text per file. A merge has one column per parent, and only what no parent has counts. */
function addedText(patch: string, parents: number): string[] {
  const mark = '+'.repeat(Math.max(1, parents));
  const files: string[][] = [];
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --')) {
      files.push([]);
      inHunk = false;
    } else if (line.startsWith('@@')) inHunk = true;
    else if (inHunk && line.startsWith(mark)) files.at(-1)?.push(line.slice(mark.length));
  }
  return files.map((lines) => lines.join('\n'));
}

async function findInCommit(sha: string, parents: number, facts: TicketFacts, git: Git): Promise<string | null> {
  const raw = await git('cat-file', 'commit', sha);
  const inMessage = findTicketText(raw.slice(raw.indexOf('\n\n') + 2), facts, 'message');
  if (inMessage) return `its message has ${inMessage}`;
  // Plumbing, so no setting of the repository changes the output. A deleted file adds nothing.
  const diff = ['diff-tree', '--root', '-r', '-M', '--no-commit-id', '--diff-filter=d', ...(parents > 1 ? ['--cc'] : [])];
  const names = (await git(...diff, '--name-only', '-z', sha)).split('\0').filter(Boolean);
  if (names.some(isPlanFile)) return 'it has a file under .pan/ or .overdeck/';
  const inName = findTicketText(names.join('\n'), facts, 'added');
  if (inName) return `the name of a file has ${inName}`;
  const patch = ['-p', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv'];
  for (const text of addedText(await git(...diff, ...patch, sha), parents)) {
    const inLines = findTicketText(text, facts, 'added');
    if (inLines) return `a line it adds has ${inLines}`;
  }
  // Git shows no lines of a file it takes for binary, and `-diff` in .gitattributes says that of any text file. A
  // combined diff ignores `--text`, so a merge is compared with each parent, and only what no parent has counts.
  const stat = (await git(...diff, '--no-renames', '--numstat', '-z', sha)).split('\0');
  for (const name of stat.filter((entry) => entry.startsWith('-\t-\t')).map((entry) => entry.slice(4)).filter((entry) => names.includes(entry))) {
    const each = addedText(await git(...diff.map((arg) => (arg === '--cc' ? '-m' : arg)), ...patch, '--text', sha, '--', `:(literal)${name}`), 1);
    const [first = [], ...others] = each.map((text) => text.split('\n'));
    const known = others.map((lines) => new Set(lines));
    const text = first.filter((line) => known.every((lines) => lines.has(line))).join('\n');
    const inFile = text.includes('\0') ? null : findTicketText(text, facts, 'added');
    if (inFile) return `a line it adds has ${inFile}`;
  }
  return null;
}

/** What the agent does about it. The refused commits are only here, so it may write them again. */
async function wayOut(issueId: string, first: { sha: string; parents: string[] }, head: string, git: Git): Promise<string> {
  const [parent] = first.parents;
  const merged = first.parents.length > 1 || (await git('rev-list', '--merges', '--count', `${first.sha}..${head}`)).trim() !== '0';
  if (!parent || merged) return `A merge lies above it, so do not write the commits again. Ask with: pan ask ${issueId}`;
  return `These commits are only on this computer, so write them again:\n  git reset --soft ${parent}\nThen make one commit per plan item, with its Item: lines and in your own words about the code, and run the command again.`;
}

/**
 * Why the commits of `head` may not leave this computer, or null. `dir` is a repository of the ticket's workspace and
 * `env` its trusted git environment. Null without any read when the ticket is not private, or when its project never
 * pushes. The text names neither what was found nor the repository of the tickets.
 */
export async function ticketTextRefusal(issueId: string, dir: string, env: NodeJS.ProcessEnv | undefined, head = 'HEAD'): Promise<string | null> {
  if (!splitProjectOf(issueId) || issueStaysLocal(issueId)) return null;
  const id = issueId.toUpperCase();
  const git: Git = async (...args) => (await execFileAsync('git', ['--no-replace-objects', ...args], {
    cwd: dir, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, ...(env ? { env } : {}),
  })).stdout;
  try {
    const commits = (await git('rev-list', '--reverse', '--topo-order', '--parents', head, '--not', '--remotes=origin'))
      .split('\n').filter(Boolean).map((line) => {
        const [sha, ...parents] = line.split(' ');
        return { sha: sha!, parents };
      });
    if (commits.length === 0) return null;
    const facts = await readTicketFacts(id, dir);
    if (!facts) return null;
    const refused: Array<{ sha: string; parents: string[]; found: string }> = [];
    for (const commit of commits) {
      const found = await findInCommit(commit.sha, commit.parents.length, facts, git);
      if (found) refused.push({ ...commit, found });
    }
    const [first] = refused;
    if (!first) return null;
    const more = refused.length > SHOWN_COMMITS ? [`  and ${refused.length - SHOWN_COMMITS} more`] : [];
    return [
      `Nothing was published. The ticket ${id} is private, and the code repository must not show its text:`,
      ...refused.slice(0, SHOWN_COMMITS).map(({ sha, found }) => `  commit ${sha.slice(0, 12)}: ${found}`),
      ...more,
      await wayOut(id, first, head, git),
    ].join('\n');
  } catch (error) {
    if (error instanceof TicketUnreadableError) return `Nothing was published. ${error.message} Its commits cannot be checked for its text. Try again later.`;
    console.warn(`[ticket-text] ${id}: the check failed in ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    return `Nothing was published. The commits of ${id} could not be checked for the text of its private ticket. Try again.`;
  }
}

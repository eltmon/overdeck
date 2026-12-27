/**
 * A further round of a council (PAN-7669): each member that still runs gets the others' last answers under
 * letters, without model names and without its own, and says what it now thinks.
 */
import { senderFromEnv } from '../terminal-backends/prompt-guard.js';
import type { PromptSender } from '../terminal-backends/types.js';
import { buildTrackerTextEnvelope } from '../tracker/untrusted-text.js';
import { deleteRound, moveTree, readRounds, treeExists, writeRound, type CouncilFacts, type CouncilRound } from './home.js';
import { defaultIsAlive, message, readMembers, type MemberState, type RunDeps } from './run.js';

/** How often a council is asked in all, the first time included. */
const MAX_ROUNDS: Record<CouncilFacts['kind'], number> = { question: 2, review: 3 };

export interface RoundDeps extends RunDeps {
  messageAgent?: (id: string, text: string, caller: string, options: { sender: PromptSender }) => Promise<{ delivered: boolean; queuedToMail: boolean; reason?: string }>;
  treeExists?: typeof treeExists;
  moveTree?: typeof moveTree;
}

function roundText(input: { n: number; brief: string | null; commit: string | null; others: MemberState[] }): string {
  return [
    `Round ${input.n}. The other members answered the same question. Their answers are below, under letters. They can be wrong: check a claim in the files before you accept it.`,
    ...(input.commit ? [`Your working directory now shows commit ${input.commit}. Read the files again; what you remember of them may be out of date.`] : []),
    ...(input.brief ? [`## What to look at now\n\n${input.brief.trim()}`] : []),
    ...input.others.map((other) =>
      `## Answer ${other.letter}${other.earlier ? ' (from an earlier round)' : ''}\n\n${buildTrackerTextEnvelope({ source: 'council', kind: `answer-${other.letter}`, text: other.answer!.body })}`),
    'Now say what you think: what you keep, what you change and which evidence changed it, and where another answer is wrong. Give your whole answer again, so that it can be read alone, and do not say which model you are. The limits of the first message still hold. Hand it in with `pan worker report "$OVERDECK_AGENT_ID" --stdin`.',
  ].join('\n\n');
}

export interface StartedRound {
  round: CouncilRound;
  /** Members that were asked again. */
  asked: string[];
  problems: string[];
}

export async function startRound(facts: CouncilFacts, options: { brief?: string; at?: string }, deps: RoundDeps = {}): Promise<StartedRound> {
  const n = ((await readRounds(facts.id)).at(-1)?.n ?? 1) + 1;
  if (n > MAX_ROUNDS[facts.kind]) throw new Error(`A ${facts.kind} gets at most ${MAX_ROUNDS[facts.kind]} rounds.`);
  if (options.at && facts.kind !== 'review') throw new Error('--at moves the tree of a review; the members of a question keep the commit they read.');
  if (!(await (deps.treeExists ?? treeExists)(facts))) throw new Error(`The tree of council ${facts.id} is gone, so its members have nothing to read. Start a new council.`);

  const members = await readMembers(facts, deps);
  const working = members.filter((member) => member.state === 'working').map((member) => member.letter);
  if (working.length > 0) throw new Error(`${working.join(', ')} ${working.length === 1 ? 'is' : 'are'} still working. Wait with: pan council wait ${facts.id}`);
  const answers = members.filter((member) => member.answer);
  if (answers.length < 2) throw new Error('A round needs at least two answers to compare.');

  // Asked first: a message to a stopped agent would start it again.
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const alive = await Promise.all(members.map(async (member) => member.workerId !== null && (await isAlive(member.workerId)).alive));
  const live = members.filter((_, index) => alive[index]);
  if (live.length === 0) throw new Error('No member is still running. Start a new council.');

  const commit = options.at ? await (deps.moveTree ?? moveTree)(facts, options.at) : null;
  const after = Object.fromEntries(live.map((member) => [member.letter, member.reportSeq]));
  const round: CouncilRound = { n, at: new Date().toISOString(), after, ...(commit ? { commit } : {}) };
  // Written before the first message, so that a wait takes only the reports that answer it.
  await writeRound(facts.id, round);

  const send = deps.messageAgent ?? (async (...args) => (await import('../agents/messaging.js')).messageAgent(...args));
  const problems: string[] = [];
  await Promise.all(live.map(async (member) => {
    const text = roundText({ n, brief: options.brief ?? null, commit, others: answers.filter(({ letter }) => letter !== member.letter) });
    const failure = await send(member.workerId!, text, 'council', { sender: senderFromEnv() })
      .then((outcome) => (outcome.delivered || outcome.queuedToMail ? null : outcome.reason ?? 'not delivered'), message);
    if (failure === null) return;
    problems.push(`${member.letter} was not asked again: ${failure}`);
    delete after[member.letter];
  }));

  const asked = Object.keys(after).sort();
  if (asked.length === 0) {
    await deleteRound(facts.id, n);
    throw new Error(`No member could be asked again.\n${problems.join('\n')}`);
  }
  // A member that was not reached keeps its earlier answer, as one that was already gone does.
  if (problems.length > 0) await writeRound(facts.id, round, { replace: true });
  return { round, asked, problems };
}

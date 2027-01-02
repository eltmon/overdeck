/**
 * PAN-8185 WI-1: says for each capability of managed bots whether it is proved, by what, and what nobody has tried yet.
 *
 * `matrixManagedBotDelivery` compares three things: the rows of `delivery-matrix-rows.ts`, what the product has now (`ManagedBotProduct`,
 * read from its own code), and the recorded evidence (`delivery-evidence.json`). It decides nothing by itself and touches nothing.
 *
 * A capability has one standing:
 * - `live-verified`: its tests passed, and each of its live checks passed for it.
 * - `live-failed`: its tests passed, and it failed when somebody tried it. A ticket names the cause.
 * - `fixture-only`: its tests passed with stand-ins. At least one live check is open, so nobody may call it verified.
 * - `blocked`: its own tests passed, and something that it needs does not work.
 * - `unproved`: a test is missing, failed or was not run.
 * - `unsupported`: Overdeck does not have it, and a page says so.
 *
 * Parity fails with one or more `problems`. An open or failed live check is no problem. It is listed, because a stand-in is not the real service.
 * Live evidence counts only for the capabilities it names, and of the entries for one capability and check only the newest counts.
 * See docs/managed-bots/delivery.md.
 */
import { redactSensitiveText } from '../../../src/lib/secret-redaction.js';
import {
  type CapabilityHost,
  LIVE_CHECKS,
  MANAGED_BOT_CAPABILITIES,
  MANAGED_BOT_ISSUES,
  type ManagedBotCapability,
  NEEDS_CONSENT,
  type ProductCatalog,
  REFERENCE,
  type ReferenceBehavior,
} from './delivery-matrix-rows.js';

export type FixtureResult = 'passed' | 'failed' | 'not-run';
export type CapabilityStanding = 'live-verified' | 'live-failed' | 'fixture-only' | 'blocked' | 'unproved' | 'unsupported';

/** What somebody saw with the real service. It names no person and holds no text of theirs. */
export interface LiveEvidence {
  readonly check: string;
  /** The rows it was tried for. Each one names this check. */
  readonly capabilities: readonly string[];
  readonly result: 'passed' | 'failed';
  /** The issue with the cause of a failure, such as `#8460`. */
  readonly ticket?: string;
  /** The system and version it ran on, such as `macOS 26.1`. */
  readonly host: string;
  readonly at: string;
  readonly operations: readonly string[];
  /** Where the redacted evidence is. */
  readonly evidence: string;
  /** The owner of the phone or the Mac agreed before the check. A check in `NEEDS_CONSENT` does not count without it. */
  readonly ownerAgreed?: boolean;
}

export interface ManagedBotEvidence {
  /** When and on what the tests ran. */
  readonly recorded: { readonly at: string; readonly commit: string; readonly host: string };
  /** The result of each test file, by its path from the root of the repository. */
  readonly fixtures: Readonly<Record<string, { readonly passed: number; readonly failed: number }>>;
  readonly live: readonly LiveEvidence[];
}

/** What the product has now. */
export interface ManagedBotProduct {
  /** The harnesses that can work behind a bot. */
  readonly agents: readonly string[];
  readonly catalogs: Readonly<Record<ProductCatalog, readonly string[]>>;
  supports(capability: ManagedBotCapability, host: CapabilityHost): boolean;
}

export interface ManagedBotMatrixInput {
  readonly product: ManagedBotProduct;
  readonly evidence: ManagedBotEvidence;
  /** Whether a test file is there. */
  hasProof(path: string): boolean;
  /** Whether a page has this heading. */
  hasPage(link: string): boolean;
  readonly capabilities?: readonly ManagedBotCapability[];
  readonly behaviors?: readonly ReferenceBehavior[];
}

export type MatrixProblemCode =
  | 'issue-without-evidence' | 'missing-behavior' | 'undocumented-difference' | 'undocumented-change' | 'missing-from-product'
  | 'unsupported-agent' | 'unsupported-host' | 'unknown-prerequisite' | 'unproved' | 'bad-live-evidence';

export interface MatrixProblem {
  readonly code: MatrixProblemCode;
  /** The capability, behavior, issue or entry it is about. */
  readonly about: string;
  readonly says: string;
}

export interface MatrixRow extends ManagedBotCapability {
  readonly standing: CapabilityStanding;
  readonly fixture: FixtureResult;
  /** One command for each place the tests run from. */
  readonly verify: readonly string[];
  /** The newest entry for each of its live checks. */
  readonly evidence: readonly LiveEvidence[];
  /** The live checks without a passed result. */
  readonly open: readonly string[];
}

export interface ManagedBotMatrix {
  readonly isParity: boolean;
  readonly rows: readonly MatrixRow[];
  readonly issues: readonly { readonly issue: string; readonly title: string; readonly rows: readonly MatrixRow[] }[];
  readonly behaviors: readonly ReferenceBehavior[];
  readonly problems: readonly MatrixProblem[];
  /** Every live check that is open, with the capabilities that wait for it. */
  readonly open: readonly { readonly check: string; readonly says: string; readonly capabilities: readonly string[] }[];
}

const FRONTEND = 'src/dashboard/frontend/';
const MAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;

function verifyCommands(proofs: readonly string[]): string[] {
  const inFrontend = proofs.filter((path) => path.startsWith(FRONTEND)).map((path) => path.slice(FRONTEND.length));
  const atRoot = proofs.filter((path) => !path.startsWith(FRONTEND));
  const inBrowser = inFrontend.filter((path) => path.endsWith('.spec.ts'));
  const units = inFrontend.filter((path) => !path.endsWith('.spec.ts'));
  return [
    ...(atRoot.length > 0 ? [`npx vitest run ${atRoot.join(' ')}`] : []),
    ...(units.length > 0 ? [`cd ${FRONTEND.slice(0, -1)} && npx vitest run ${units.join(' ')}`] : []),
    ...(inBrowser.length > 0 ? [`npm run build && cd ${FRONTEND.slice(0, -1)} && npx playwright test ${inBrowser.join(' ')}`] : []),
  ];
}

function fixtureOf(proofs: readonly string[], { fixtures }: ManagedBotEvidence, hasProof: (path: string) => boolean): FixtureResult {
  if (proofs.length === 0 || proofs.some((path) => !hasProof(path) || (fixtures[path]?.passed ?? 0) + (fixtures[path]?.failed ?? 0) === 0)) return 'not-run';
  return proofs.some((path) => fixtures[path]!.failed > 0) ? 'failed' : 'passed';
}

/** The newest entry for this capability and check. Of two with the same time, the later one in the file. */
function newestFor(live: readonly LiveEvidence[], key: string, check: string): LiveEvidence | undefined {
  return live.filter((entry) => entry.check === check && entry.capabilities.includes(key))
    .reduce<LiveEvidence | undefined>((newest, entry) => (newest === undefined || Date.parse(entry.at) >= Date.parse(newest.at) ? entry : newest), undefined);
}

/** Why an entry does not count as evidence, or null. */
function whyNotEvidence(entry: LiveEvidence, byKey: ReadonlyMap<string, ManagedBotCapability>): string | null {
  if (LIVE_CHECKS[entry.check] === undefined) return 'there is no such check';
  if (!entry.host.trim() || !entry.evidence.trim() || entry.operations.length === 0 || Number.isNaN(Date.parse(entry.at))) return 'it has to name the host, the time, what was done and where the evidence is';
  if (!entry.capabilities?.length || !entry.capabilities.every((key) => byKey.get(key)?.live.includes(entry.check))) return 'it has to name the capabilities it was tried for, and each of them needs this check';
  if (entry.result !== 'passed' && entry.result !== 'failed') return 'its result is neither "passed" nor "failed"';
  if (entry.result === 'failed' && !/^#\d+$/.test(entry.ticket ?? '')) return 'it failed, and it names no ticket such as #8460';
  if (NEEDS_CONSENT.includes(entry.check) && entry.ownerAgreed !== true) return 'it does not say that the owner of the device agreed';
  const text = [entry.host, entry.evidence, ...entry.operations].join('\n');
  return MAIL.test(text) || redactSensitiveText(text) !== text ? 'it holds a credential or an address of a person' : null;
}

export function matrixManagedBotDelivery(input: ManagedBotMatrixInput): ManagedBotMatrix {
  const { product, evidence, hasProof, hasPage, capabilities = MANAGED_BOT_CAPABILITIES, behaviors = REFERENCE.behaviors } = input;
  const problems: MatrixProblem[] = [];
  const problem = (code: MatrixProblemCode, about: string, says: string): void => void problems.push({ code, about, says });
  const byKey = new Map(capabilities.map((capability) => [capability.key, capability]));

  const live = evidence.live.filter((entry) => {
    const why = whyNotEvidence(entry, byKey);
    if (why !== null) problem('bad-live-evidence', entry.check, `This entry does not count: ${why}.`);
    return why === null;
  });

  const works = new Map<string, boolean>();
  /** Whether a capability and everything that it needs passed. */
  function isWorking(key: string, above: readonly string[] = []): boolean {
    const known = works.get(key);
    if (known !== undefined) return known;
    const capability = byKey.get(key);
    const isOk = capability !== undefined && !above.includes(key) && capability.unsupported === undefined
      && fixtureOf(capability.proofs, evidence, hasProof) === 'passed' && capability.needs.every((need) => isWorking(need, [...above, key]));
    works.set(key, isOk);
    return isOk;
  }

  const rows = capabilities.map((capability): MatrixRow => {
    const { key, needs, agents, hosts, proofs, unsupported } = capability;
    const fixture = fixtureOf(proofs, evidence, hasProof);
    const seen = capability.live.flatMap((check) => newestFor(live, key, check) ?? []);
    const open = capability.live.filter((check) => !seen.some((entry) => entry.check === check && entry.result === 'passed'));
    const row = { ...capability, fixture, verify: verifyCommands(proofs), evidence: seen, open };
    if (unsupported !== undefined) {
      if (!hasPage(unsupported.page)) problem('undocumented-difference', key, `No page tells that Overdeck does not have this: ${unsupported.page}`);
      return { ...row, standing: 'unsupported' };
    }
    for (const need of needs) if (!byKey.has(need)) problem('unknown-prerequisite', key, `It needs "${need}", which has no row.`);
    for (const agent of agents) if (!product.agents.includes(agent)) problem('unsupported-agent', key, `It is promised for ${agent}, and Overdeck cannot run a bot with it.`);
    if (hosts.length === 0) problem('unsupported-host', key, 'It names no host.');
    for (const host of hosts) if (!product.supports(capability, host)) problem('unsupported-host', key, `It is promised on ${host}, and Overdeck does not have it there.`);
    if (fixture !== 'passed') {
      const bad = proofs.filter((path) => fixtureOf([path], evidence, hasProof) !== 'passed');
      problem('unproved', key, bad.length === 0 ? 'It names no test.' : `No passed result: ${bad.join(', ')}`);
      return { ...row, standing: 'unproved' };
    }
    if (!needs.every((need) => isWorking(need))) return { ...row, standing: 'blocked' };
    if (seen.some(({ result }) => result === 'failed')) return { ...row, standing: 'live-failed' };
    return { ...row, standing: capability.live.length > 0 && open.length === 0 ? 'live-verified' : 'fixture-only' };
  });

  // What the product has and the matrix does not know, and the other way round.
  for (const catalog of Object.keys(product.catalogs) as ProductCatalog[]) {
    const listed = capabilities.flatMap((capability) => (capability.product?.catalog === catalog ? [capability.product.id] : []));
    for (const id of product.catalogs[catalog]) if (!listed.includes(id)) problem('undocumented-change', `${catalog}.${id}`, 'The product has this, and no capability tells of it.');
    for (const id of listed) if (!product.catalogs[catalog].includes(id)) problem('missing-from-product', `${catalog}.${id}`, 'A capability promises this, and the product does not have it.');
  }
  for (const agent of product.agents) if (!capabilities.some(({ agents }) => agents.includes(agent))) problem('undocumented-change', `agents.${agent}`, 'The product runs bots with this agent, and no capability tells of it.');

  // What the reference does.
  for (const { id, says, answeredBy, difference } of behaviors) {
    const answer = byKey.get(answeredBy);
    if (answer === undefined) problem('missing-behavior', id, `Nothing answers this: ${says}`);
    if (difference !== undefined && !hasPage(difference.page)) problem('undocumented-difference', id, `No page tells our users of this difference: ${difference.page}`);
  }

  const issues = Object.entries(MANAGED_BOT_ISSUES).map(([issue, title]) => ({ issue, title, rows: rows.filter((row) => row.issue === issue) }));
  for (const { issue, title, rows: own } of issues) {
    if (!own.some(({ standing }) => standing === 'fixture-only' || standing === 'live-failed' || standing === 'live-verified')) problem('issue-without-evidence', issue, `No working capability shows that Overdeck can ${title}.`);
  }
  for (const { key, issue } of rows) if (MANAGED_BOT_ISSUES[issue] === undefined) problem('undocumented-change', key, `${issue} is no issue of this campaign.`);

  const open = Object.entries(LIVE_CHECKS).map(([check, says]) => ({ check, says, capabilities: rows.filter((row) => row.open.includes(check)).map(({ key }) => key) }))
    .filter((entry) => entry.capabilities.length > 0);
  return { isParity: problems.length === 0, rows, issues, behaviors, problems, open };
}

const STANDING_WORDS: Readonly<Record<CapabilityStanding, string>> = {
  'live-verified': 'Verified live', 'live-failed': 'Failed live', 'fixture-only': 'Tested with stand-ins, not verified live', blocked: 'Blocked', unproved: 'Not proved', unsupported: 'Not supported',
};
const HOST_WORDS: Readonly<Record<CapabilityHost, string>> = { linux: 'Linux', macos: 'macOS', windows: 'Windows', linked: 'a linked computer' };
const cell = (text: string): string => text.replaceAll('|', '\\|');
const table = (head: readonly string[], lines: readonly (readonly string[])[]): string =>
  [head, head.map(() => '---'), ...lines].map((cells) => `| ${cells.map(cell).join(' | ')} |`).join('\n');

/** The matrix as a page. `docs/managed-bots/parity.md` is exactly this. */
export function managedBotMatrixPage(matrix: ManagedBotMatrix, { recorded, live }: ManagedBotEvidence): string {
  const count = (standing: CapabilityStanding): number => matrix.rows.filter((row) => row.standing === standing).length;
  const pageLink = (link: string): string => `[${link.split('#')[0]}](../../${link})`;
  const ticketLink = (ticket: string): string => `[${ticket}](https://github.com/eltmon/overdeck/issues/${ticket.slice(1)})`;
  return [
    '# Managed bots: what is proved',
    'This page is made by `tests/integration/managed-bots/__tests__/delivery-matrix.test.ts`. Do not edit it. What the words mean and how to make it again is in [Managed bot delivery](delivery.md).',
    `The tests ran on ${recorded.at.slice(0, 10)} on ${recorded.host}, at commit \`${recorded.commit.slice(0, 12)}\`. The reference is the public documentation of Orca Bots, v${REFERENCE.version}, read on ${REFERENCE.readOn}.`,
    `**${matrix.isParity ? 'No required behavior is missing' : 'Parity is not reached'}.** Of ${matrix.rows.length} capabilities, ${count('live-verified')} are verified live, ${count('live-failed')} failed when they were tried live, ${count('fixture-only')} are tested with stand-ins only, ${count('blocked')} are blocked, ${count('unproved')} are not proved and ${count('unsupported')} are not supported.`,
    ...(matrix.problems.length === 0 ? [] : ['## Problems', table(['About', 'Problem'], matrix.problems.map(({ about, code, says }) => [`\`${about}\``, `\`${code}\`: ${says}`]))]),
    '## Capabilities',
    ...matrix.issues.flatMap(({ issue, title, rows }) => [
      `### ${issue}: ${title}`,
      table(['Key', 'Capability', 'Standing', 'Needs', 'Agent', 'Runs on', 'Open live checks'], rows.map((row) => [
        `\`${row.key}\``, row.unsupported ? `${row.title}. ${row.unsupported.says}` : row.title, STANDING_WORDS[row.standing],
        row.needs.map((need) => `\`${need}\``).join(', ') || 'nothing', row.agents.join(', ') || 'none', row.hosts.map((host) => HOST_WORDS[host]).join(', ') || 'nowhere',
        row.open.map((check) => `\`${check}\``).join(', ') || 'none',
      ])),
    ]),
    '## What was tried live',
    ...(live.length === 0 ? ['Nobody has tried anything live yet.'] : [
      'Somebody tried these with the real thing. A result counts only for the capabilities in its line.',
      table(['Check', 'Capabilities', 'Result', 'Where and when', 'What was done', 'Evidence'], live.map(({ check, capabilities, result, ticket, host, at, operations, evidence }) => [
        `\`${check}\``, capabilities.map((key) => `\`${key}\``).join(', '), result === 'passed' ? 'Passed' : `Failed: ${ticketLink(ticket ?? '#0')}`, `${host}, ${at.slice(0, 10)}`, operations.join('; '), `\`${evidence}\``,
      ])),
    ]),
    '## Live checks that are open',
    'Until somebody does a check for a capability and records that it passed, the capability stays unverified.',
    table(['Check', 'What has to be tried', 'Capabilities'], matrix.open.map(({ check, says, capabilities }) => [`\`${check}\``, says, `${capabilities.length}`])),
    '## Differences from the reference',
    table(['The reference', 'Overdeck', 'Page'], matrix.behaviors.flatMap(({ says, answeredBy, difference }) => {
      const told = difference ?? matrix.rows.find(({ key }) => key === answeredBy)?.unsupported;
      return told ? [[says, told.says, pageLink(told.page)]] : [];
    })),
    '## Tests of each capability',
    table(['Key', 'Command'], matrix.rows.filter(({ verify }) => verify.length > 0).map(({ key, verify }) => [`\`${key}\``, verify.map((command) => `\`${command}\``).join('<br />')])),
  ].join('\n\n') + '\n';
}

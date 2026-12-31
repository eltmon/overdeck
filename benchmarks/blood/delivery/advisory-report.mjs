/**
 * PAN-8104: turns cases.json and explore.json into report.json, a Markdown
 * summary and GitHub annotations. Everything here is a pure function of its
 * input. A part that is missing or incomplete makes the report inconclusive;
 * the parts that exist are still shown.
 */
import { faultSet } from './report.mjs';

/** The first text of every output of this check. */
export const NOTICE = 'A green job is not a safety verdict. It only says that this check ended; read the report. Overdeck may hold a merge while it runs or when it was cancelled on the current head. A finding never holds one.';

export const REPORT_SCHEMA = 'overdeck.blood-delivery.report/1';
const MAX_TEXT = 300;
const MAX_SHOWN = 10;
const FIRST_CASE = 'stray-enter-143';

const ADVISORY = 'benchmarks/blood/delivery/advisory.mjs';
const gated = (command) => `node scripts/gate-admitted.mjs chain:blood-delivery -- ${command}`;
export const COMMANDS = Object.freeze({
  cases: gated(`node --import tsx ${ADVISORY} cases`),
  oneCase: `npx vitest run --config benchmarks/blood/delivery/vitest.config.mjs -t ${FIRST_CASE}`,
  explore: gated(`timeout 10m node --import tsx ${ADVISORY} explore --toolchain /path/to/blood-0.0.26-linux-x86_64.tar.gz`),
  report: `node --import tsx ${ADVISORY} report`,
  replay: gated(`node --import tsx ${ADVISORY} replay --from report.json`),
});

/** One line of at most 300 characters, without a path of this machine. `places` holds `[path, name]`. */
export function sanitize(text, places) {
  let clean = String(text);
  for (const [path, name] of [...places].filter(([path]) => path?.length > 1).sort(([a], [b]) => b.length - a.length)) clean = clean.replaceAll(path, name);
  clean = clean.replace(/<overdeck-home>\/tmp\/blood-delivery\/run-\w+/g, '<scratch>').replace(/\s+/g, ' ').trim();
  return clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT - 3)}...` : clean;
}

const cleaned = (value, places) => {
  if (typeof value === 'string') return sanitize(value, places);
  if (Array.isArray(value)) return value.map((entry) => cleaned(entry, places));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cleaned(entry, places)]));
  return value;
};

/** Why one result file cannot carry a full verdict. */
function fileProblems(mode, file, sourcesHash) {
  if (!file) return [{ source: mode, kind: 'not-run', detail: `${mode}.json is missing or cannot be read, so this part did not run` }];
  const problems = file.problems.map((problem) => ({ source: mode, ...problem }));
  if (file.phase !== 'done') problems.push({ source: mode, kind: 'stopped', detail: `the run stopped in the phase ${file.phase}` });
  if (file.sourcesHash !== sourcesHash) problems.push({ source: mode, kind: 'stale-result', detail: `${mode}.json was made from other source files than the ones in this checkout` });
  const unsure = file.findings.filter((finding) => finding.verdict === 'inconclusive');
  if (unsure.length > 0) problems.push({ source: mode, kind: 'inconclusive-finding', detail: `${unsure.length} without a verdict, first ${unsure[0].id}: ${unsure[0].reason}` });
  return problems;
}

/** Steps of the workflow that failed, from `toJSON(steps)`. */
function stepProblems(steps) {
  if (!steps) return [];
  try {
    return Object.entries(JSON.parse(steps)).filter(([, step]) => step.outcome === 'failure').map(([id]) => ({ source: 'workflow', kind: 'setup', detail: `the workflow step ${id} failed or reached its time limit` }));
  } catch {
    return [{ source: 'workflow', kind: 'setup', detail: 'the results of the workflow steps cannot be read' }];
  }
}

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function resultSentence({ problems, added, cases }) {
  const known = cases.filter((entry) => entry.verdict === 'still-present').length;
  const gone = cases.filter((entry) => entry.verdict === 'no-longer-reproduced').length;
  const parts = [
    added.length > 0 ? `${plural(added.length, 'new failure')}` : problems.length > 0 ? 'no new failure in the part that ran' : 'no new failure',
    cases.length > 0 ? `${known} of the ${cases.length} archived cases still fail${gone > 0 ? ` and ${gone} no longer reproduced` : ''}` : 'the archived cases were not replayed',
  ];
  const text = `${parts.join('; ')}.`;
  if (problems.length > 0) return `Inconclusive (${[...new Set(problems.map((problem) => problem.kind))].join(', ')}): ${text}`;
  return `${text[0].toUpperCase()}${text.slice(1)}`;
}

/** The whole report. `context` holds facts of this checkout and this run; `places` the paths to hide. */
export function buildReport({ cases, explore, context, places }) {
  const { steps, sourcesHash, pilotRuns, ...tested } = context;
  const problems = [...fileProblems('cases', cases, sourcesHash), ...fileProblems('explore', explore, sourcesHash), ...stepProblems(steps)];
  const caseFindings = [...(cases?.findings ?? [])].sort((a, b) => Number(b.id === FIRST_CASE) - Number(a.id === FIRST_CASE));
  const own = new Set(caseFindings.map((finding) => finding.key));
  const all = [...new Map([...caseFindings, ...(explore?.findings ?? [])].map((finding) => [finding.key, finding])).values()];
  const needsTrace = (finding) => ['added', 'diverged'].includes(finding.verdict) || (finding.verdict === 'still-present' && !finding.sameOutcome);
  const findings = all.filter((finding) => !own.has(finding.key) && needsTrace(finding));
  const others = all.filter((finding) => !own.has(finding.key) && !needsTrace(finding));
  const added = findings.filter((finding) => finding.verdict === 'added');
  const count = (entries, key) => entries.reduce((sum, entry) => ({ ...sum, [entry[key]]: (sum[entry[key]] ?? 0) + 1 }), {});
  const conclusions = { 'holds-within-bounds': 'no-violation-found' };
  const walks = (explore?.walks ?? []).map((walk) => ({ ...walk, conclusion: conclusions[walk.conclusion] ?? walk.conclusion }));
  return cleaned({
    notice: NOTICE,
    schema: REPORT_SCHEMA,
    status: problems.length > 0 ? 'inconclusive' : 'complete',
    result: resultSentence({ problems, added, cases: caseFindings }),
    tested,
    toolchain: explore?.toolchain ? { version: explore.toolchain.version, clang: explore.toolchain.clang, archiveSha256: explore.toolchain.archiveSha256 } : null,
    verdicts: Object.fromEntries([...new Set(all.map((finding) => finding.rule))].sort().map((rule) => [rule, count(all.filter((finding) => finding.rule === rule), 'verdict')])),
    problems,
    cases: caseFindings,
    findings,
    others: Object.fromEntries([...new Set(others.map((finding) => finding.verdict))].sort().map((verdict) => [verdict, others.filter((finding) => finding.verdict === verdict).map((finding) => finding.id)])),
    notExplored: all.filter((finding) => finding.coverage === 'not-explored').map((finding) => finding.id),
    walks,
    capped: explore?.capped ?? [],
    probe: explore?.probe ?? null,
    controls: { cases: cases?.health?.controls ?? [], explore: explore?.controls ?? [] },
    conformance: explore?.conformance ?? null,
    durationsMs: { cases: cases?.durations ?? null, explore: explore?.durations ?? null },
    maxWalkRssBytes: walks.length > 0 ? Math.max(...walks.map((walk) => walk.maxRssBytes)) : null,
    pilot: count(pilotRuns.map((run) => ({ conclusion: conclusions[run.conclusion] ?? run.conclusion })), 'conclusion'),
    commands: COMMANDS,
  }, places);
}

const code = (text) => `\`${String(text).replaceAll('`', "'")}\``;
const list = (values) => values.map(code).join(', ');
const describeEvent = (event) => {
  if (event.type === 'paste') return `${event.actor} pastes into pane ${event.incarnation}${event.landed ? '' : ', and the text is lost'}`;
  if (event.type === 'result') return `${event.actor} ends with ${code(event.result)}`;
  const target = event.menu ? 'and answers a menu' : event.payload > 0 ? `and submits ${plural(event.payload, 'copy').replace('copys', 'copies')}${event.foreign ? ' with text of the operator' : ''}` : event.foreign ? 'and submits text of the operator' : 'into an empty composer';
  return `${event.actor} sends Enter to pane ${event.incarnation} ${target}`;
};

function renderFailure({ id, rule, reason, trace, observed }) {
  return [
    `### ${code(id)}`, '',
    `Rule: ${code(rule)}. Faults: ${faultSet(trace)}. ${reason}`, '',
    ...trace.actions.map(({ actor, op, outcome }, index) => `${index + 1}. ${actor} ${op}${outcome && outcome !== 'ok' ? ` (${outcome})` : ''}`), '',
    `What the real TypeScript did: ${observed.events.map(describeEvent).join('; ') || 'nothing that an observer sees'}.`, '',
    `End state: ${code(Object.entries(observed.post).map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`).join(' '))}`, '',
    '```bash', `${COMMANDS.replay} --id ${id}`, '```', '',
  ];
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const more = (entries) => (entries.length > MAX_SHOWN ? [`${entries.length - MAX_SHOWN} more in the artifact.`, ''] : []);

export function renderMarkdown(report) {
  const added = report.findings.filter((finding) => finding.verdict === 'added');
  const changed = report.findings.filter((finding) => finding.verdict !== 'added');
  const seen = (controls) => `${controls.filter((control) => control.faulty === true && control.healthy === false).length} of ${controls.length}`;
  const { walks, conformance, pilot, durationsMs } = report;
  const differ = walks.filter((walk) => walk.pilot);
  return [
    report.notice, '',
    `**${report.result}**`, '',
    `Tested commit ${code(report.tested.commit)}${report.tested.pullRequestHead ? `, pull request head ${code(report.tested.pullRequestHead)}` : ''}. Delivery files changed since the pilot: ${list(report.tested.subjectsChangedSincePilot) || 'none'}.`, '',
    '## New failures', '',
    ...(added.length === 0 ? [report.status === 'complete' ? 'None.' : 'None in the part that ran.', ''] : added.slice(0, MAX_SHOWN).flatMap(renderFailure)), ...more(added),
    `## The ${report.cases.length || 11} archived cases`, '',
    ...(report.cases.length === 0 ? ['Not replayed.', ''] : [
      '| Case | Rule | Verdict | Same events and end state | Reason |', '| --- | --- | --- | --- | --- |',
      ...report.cases.map((entry) => `| ${code(entry.id)} | ${code(entry.rule)} | ${entry.verdict} | ${entry.sameOutcome === null ? 'unknown' : entry.sameOutcome ? 'yes' : 'no'} | ${entry.reason.replaceAll('|', '\\|')} |`), '',
      `Planted defects seen: ${seen(report.controls.cases)}.`, '',
    ]),
    ...(changed.length === 0 ? [] : [
      'Other known findings that now behave differently:', '',
      ...changed.slice(0, MAX_SHOWN).map((entry) => `- ${code(entry.id)}: ${entry.verdict}. ${entry.reason}`), '', ...more(changed),
    ]),
    ...Object.entries(report.others).map(([verdict, ids]) => `- Other findings, ${verdict}: ${ids.length}`),
    ...(report.notExplored.length > 0 ? [`- Not explored again, so judged only by their own replay: ${report.notExplored.length}`] : []), '',
    '## Problems', '',
    ...(report.problems.length === 0 ? ['None.'] : report.problems.map((problem) => `- **${problem.kind}** (${problem.source}): ${code(problem.detail)}`)), '',
    '## Walks', '',
    ...(walks.length === 0 ? ['The model was not explored.'] : [
      `${walks.length} walks in ${new Set(walks.map((walk) => walk.id.split('/')[0])).size} fault profiles. ${differ.length === 0 ? 'Each ended as in the pilot.' : `Ended otherwise than in the pilot: ${differ.map((walk) => `${code(walk.id)} (${walk.pilot === 'holds-within-bounds' ? 'no-violation-found' : walk.pilot}, now ${walk.conclusion})`).join(', ')}.`}`, '',
      `Inconclusive because they used up their states: ${list(report.capped) || 'none'}.`, '',
      ...(conformance ? [`Sampled paths that the real code follows: ${conformance.matching} of ${conformance.samples}. Planted defects seen: ${seen(report.controls.explore)}.`] : []),
    ]), '',
    '## Cost', '',
    ...(durationsMs.cases?.totalMs ? [`- Archived cases: ${seconds(durationsMs.cases.totalMs)}`] : []),
    ...(durationsMs.explore?.totalMs ? [`- Exploration: ${seconds(durationsMs.explore.totalMs)}`] : []),
    ...(report.maxWalkRssBytes ? [`- Largest memory of a walk: ${Math.round(report.maxWalkRssBytes / 1024 ** 2)} MiB`] : []), '',
    '## Pilot, for context only', '',
    `The walks of the pilot (PAN-7965): ${pilot['no-violation-found'] ?? 0} without violation, ${pilot.violated ?? 0} violated, ${pilot.inconclusive ?? 0} capped. These are not results of this run.`, '',
    'This does not show exactly-once delivery.', '',
  ].join('\n');
}

/** One line for a GitHub command: at most 300 characters, also after the escape. */
export function escapeAnnotation(text, places = []) {
  const escaped = sanitize(text, places).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  return escaped.length > MAX_TEXT ? escaped.slice(0, MAX_TEXT).replace(/%.?$/, '') : escaped;
}

export function annotations(report) {
  const warning = (text) => `::warning title=Blood delivery::${escapeAnnotation(text)}`;
  const added = report.findings.filter((finding) => finding.verdict === 'added').slice(0, MAX_SHOWN);
  const kinds = [...new Set(report.problems.map((problem) => problem.kind))];
  const known = Object.values(report.verdicts).reduce((sum, counts) => sum + (counts['still-present'] ?? 0), 0);
  return [
    ...added.map((finding) => warning(`New failure ${finding.id}: ${finding.rule} after ${finding.trace.actions.length} actions, faults: ${faultSet(finding.trace)}`)),
    ...kinds.map((kind) => { const own = report.problems.filter((problem) => problem.kind === kind); return warning(`${kind} (${own.length}): ${own[0].detail}`); }),
    ...(report.status === 'complete' ? [] : [warning(`The report is incomplete. ${report.result}`)]),
    ...(known > 0 ? [`::notice title=Blood delivery::${escapeAnnotation(`${plural(known, 'known failure')} still present. ${NOTICE}`)}`] : []),
  ];
}

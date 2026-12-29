/**
 * PAN-7824: the known flaws of the packages that are built into `dist`. `npm audit` cannot see them: for the person who
 * installs Overdeck they are no packages any more. Called by clean-install-check.mjs, with the same rule: a critical or
 * high finding needs a row with a reason and a date in clean-install-exceptions.json, and that row has `"bundled": true`.
 * No other row counts here. A `lockOnly` row says that a package does not reach a user, and here it does.
 */
const LIMIT_MS = 60_000;

/** Asks the endpoint that `npm audit` asks. `packages` comes from `bundledPackages()`. */
export async function askRegistry(packages, registry = process.env.npm_config_registry ?? 'https://registry.npmjs.org/') {
  const versions = {};
  for (const { name, version } of packages) (versions[name] ??= []).push(version);
  const response = await fetch(new URL('-/npm/v1/security/advisories/bulk', registry.endsWith('/') ? registry : `${registry}/`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(versions),
    signal: AbortSignal.timeout(LIMIT_MS),
  });
  if (!response.ok) throw new Error(`the registry answered ${response.status} for what is built in`);
  return response.json();
}

/** `answer`: `{ [package]: [{ url, severity, title, vulnerable_versions }] }`, and `{}` when nothing is known. */
export function judgeBundle({ packages, answer, exceptions }) {
  const lists = answer && typeof answer === 'object' && !Array.isArray(answer) ? Object.entries(answer) : null;
  if (!lists?.every(([, list]) => Array.isArray(list) && list.every((one) => typeof one?.url === 'string' && typeof one.severity === 'string'))) {
    throw new Error('the registry gave no result for what is built in');
  }
  const found = new Map();
  for (const [name, list] of lists) {
    const versions = packages.filter((one) => one.name === name).map((one) => one.version).join(', ');
    for (const { url, severity, title, vulnerable_versions: range } of list) {
      if (!['high', 'critical'].includes(severity)) continue;
      found.set(`${url.split('/').pop()} ${name}`, `${name} ${versions}, built in, is in ${range} (${severity}): ${title} ${url}`);
    }
  }
  const rows = exceptions.filter((row) => row.bundled).map((row) => `${row.id} ${row.package}`);
  return {
    refused: [...found].filter(([key]) => !rows.includes(key)).map(([, text]) => text),
    accepted: [...found].filter(([key]) => rows.includes(key)).map(([, text]) => text),
    stale: rows.filter((key) => !found.has(key)).map((key) => `${key} (bundled)`),
  };
}

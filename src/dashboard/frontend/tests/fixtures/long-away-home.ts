/**
 * PAN-8326: homes for the way back to the simple view. `OVERDECK_HOME` is `<root>/overdeck`, and the programs
 * of the dashboard see `<root>/home`, with a stub `claude` that is signed in.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDatabase } from '../../../../lib/database/driver.js';
import { OVERDECK_DB_FILENAME } from '../../../../lib/overdeck/paths.js';
import { claudeProjectDir, claudeProjectsRoot } from '../../../../lib/runtimes/storage/claude-code.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './isolated-dashboard.js';

const DAY_MS = 86_400_000;

/** A home with one project, so Home shows everything although nobody chose. */
export function writeProjectHome(root: string): void {
  for (const folder of ['overdeck', 'garden', 'home/.local/bin', 'home/.claude']) mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, 'overdeck/projects.yaml'), `projects:\n  garden:\n    name: Garden\n    path: ${join(root, 'garden')}\n`);
  writeFileSync(join(root, 'home/.local/bin/claude'), `#!${process.execPath}
const [first] = process.argv.slice(2);
if (first === '--version' || first === '-v') console.log('2.1.358 (Claude Code)');
else if (first === 'auth') console.log('{"loggedIn":true}');
`, { mode: 0o755 });
  writeFileSync(join(root, 'home/.claude/.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: 'stand-in', refreshToken: 'stand-in', expiresAt: Date.now() + DAY_MS, scopes: ['user:inference'], subscriptionType: 'max' },
  }));
}

export function startOnHome(root: string, port?: number): Promise<IsolatedDashboard> {
  return startIsolatedDashboard({
    home: join(root, 'overdeck'),
    port,
    simpleView: true,
    env: { HOME: join(root, 'home'), PATH: `${join(root, 'home/.local/bin')}:${process.env.PATH}` },
  });
}

/** The dashboard of somebody whose last conversation, its transcript and the last choice are `days` days old. */
export async function startLongAway(root: string, days: number): Promise<IsolatedDashboard> {
  writeProjectHome(root);
  // The first start makes the database.
  const first = await startOnHome(root);
  await first.stop({ keepHome: true });

  const then = Date.now() - days * DAY_MS;
  const at = new Date(then).toISOString();
  const cwd = join(root, 'garden');
  const [id, session] = [randomUUID(), randomUUID()];
  const db = openDatabase(join(first.home, OVERDECK_DB_FILENAME));
  db.prepare(`INSERT INTO conversations (id, name, title, cwd, created_at, ended_at, status, harness, model, tmux_session, started_by)
    VALUES (?, 'garden-page', 'A web page about my garden', ?, ?, ?, 'ended', 'claude-code', 'claude-opus-5-6', 'conv-garden-page', 'operator')`).run(id, cwd, then, then);
  db.prepare("INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, 'claude-code', ?, ?)").run(id, session, then);
  db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('home.view_choice', ?, ?)").run(JSON.stringify({ view: 'everything', at }), then);
  db.close();

  const transcript = join(claudeProjectDir(cwd, claudeProjectsRoot(join(root, 'home'))), `${session}.jsonl`);
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, `${JSON.stringify({ type: 'user', uuid: randomUUID(), sessionId: session, cwd, timestamp: at, message: { role: 'user', content: 'A web page about my garden' } })}\n`);
  utimesSync(transcript, then / 1000, then / 1000);
  return startOnHome(root);
}

/**
 * What the shared conversation rows save (PAN-7189). Run: npx tsx scripts/measure-conversation-reads.ts
 *
 * Stands for 30 s on a quiet dashboard server: 40 reads of the conversation list over 5,500
 * rows, 100 ms apart, with a commit to another table by a second connection before each read
 * and one conversation write halfway. "Before" runs the list query for each read, as the
 * server did; "after" calls listConversations(). Only the time inside the reads counts.
 * Exits 1 when "after" takes 20 ms or more.
 *
 * Works on a database in a new temporary folder and never opens the user's own.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const ROWS = 5_500;
const LISTED = 200;
const ACTIVE = 10;
const ARCHIVED = 2_200;
const READS = 40;
const GAP_MS = 100;
const LIMIT_MS = 20;

const home = mkdtempSync(join(tmpdir(), 'overdeck-measure-reads-'));
// Before any import from src/: some modules read OVERDECK_HOME when they load.
process.env.OVERDECK_HOME = home;

async function measure(): Promise<boolean> {
  const { openDatabase } = await import('../src/lib/database/driver.js');
  const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../src/lib/overdeck/infra.js');
  const { getOverdeckDatabasePath } = await import('../src/lib/overdeck/paths.js');
  const { LEGACY_CONVERSATION_SELECT } = await import('../src/lib/overdeck/conversation-select.js');
  const { listConversations, rowToLegacyConversation } = await import('../src/lib/overdeck/conversations.js');
  type Row = Parameters<typeof rowToLegacyConversation>[0];

  const path = getOverdeckDatabasePath();
  if (!path.startsWith(home + sep)) throw new Error(`refusing to use ${path}: not in the temporary folder`);
  const db = getOverdeckDatabase();
  const other = openDatabase(path);
  try {
    db.transaction(() => {
      const row = db.prepare(`INSERT INTO conversations
        (id, name, cwd, harness, model, title, created_at, archived_at, tmux_session, status, started_by)
        VALUES (?, ?, '/home/user/project', 'claude-code', 'model', ?, ?, ?, ?, ?, 'unknown')`);
      const file = db.prepare(`INSERT INTO conversation_files (conversation_id, harness, locator, created_at)
        VALUES (?, 'claude-code', ?, ?)`);
      const listedEvery = Math.floor(ROWS / LISTED);
      let listed = 0;
      let archived = 0;
      for (let i = 0; i < ROWS; i += 1) {
        const isListed = i % listedEvery === 0 && listed < LISTED;
        const isArchived = !isListed && archived < ARCHIVED && i % 2 === 1;
        const name = isListed || isArchived ? `talk-${i}` : `agent-${i}`;
        row.run(`id-${i}`, name, `Conversation number ${i}`, i, isArchived ? i : null, `conv-${name}`,
          isListed && listed < ACTIVE ? 'active' : 'ended');
        file.run(`id-${i}`, `session-${i}-a`, i);
        file.run(`id-${i}`, `session-${i}-b`, i + 1);
        if (isListed) listed += 1;
        if (isArchived) archived += 1;
      }
    })();

    const commit = other.prepare(`INSERT INTO app_settings (key, value) VALUES ('measure', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
    const write = other.prepare("UPDATE conversations SET title = ? WHERE id = 'id-0'");
    const run = async (label: string, read: () => readonly unknown[]): Promise<number> => {
      let total = 0;
      for (let i = 0; i < READS; i += 1) {
        await delay(GAP_MS);
        commit.run(`${label} ${i}`);
        if (i === READS / 2) write.run(label);
        const start = performance.now();
        const rows = read();
        total += performance.now() - start;
        if (rows.length !== LISTED) throw new Error(`${label}: ${rows.length} rows listed, expected ${LISTED}`);
      }
      console.log(`${label}: ${total.toFixed(1)} ms in ${READS} reads (${(total / READS).toFixed(2)} ms each)`);
      return total;
    };

    console.log(`${ROWS} conversation rows, ${LISTED} of them listed`);
    await run('before', () => db.prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE c.archived_at IS NULL AND c.name NOT LIKE 'agent-%' AND c.name NOT LIKE 'planning-%'
        AND c.name NOT LIKE 'specialist-%' AND c.origin <> 'vault'
      ORDER BY c.created_at DESC`).all<Row>().map(rowToLegacyConversation));
    const after = await run('after', () => listConversations());
    console.log(after < LIMIT_MS ? `ok: after is under ${LIMIT_MS} ms` : `too slow: after must stay under ${LIMIT_MS} ms`);
    return after < LIMIT_MS;
  } finally {
    other.close();
    closeOverdeckDatabase();
  }
}

try {
  if (!(await measure())) process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}

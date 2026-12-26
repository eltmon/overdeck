/** PAN-7208: real `cost_events` rows for the token rate in the top bar, and a wait for its layout. */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@playwright/test';

const MINUTE = 60_000;
/** Repeats every five minutes, so the average over any five full minutes is 47,000. */
const OUTPUT_PER_MINUTE = [30_000, 55_000, 40_000, 70_000, 40_000];

/** Sessions `conv-rate-0` to `conv-rate-2` write 47,000 tokens a minute. Call it before the first page opens. */
export function seedTokenRate(home: string): void {
  // Rows for the minutes to come count once their minute is full, so the rate holds for the whole run.
  const now = Math.floor(Date.now() / MINUTE);
  // The dashboard already runs and may be writing; without a timeout this fails at once with "database is locked".
  const db = new DatabaseSync(path.join(home, 'overdeck.db'), { timeout: 10_000 });
  const insert = db.prepare(`INSERT INTO cost_events
    (ts, agent_id, session_type, provider, model, input, output, cache_read, cache_write, cost)
    VALUES (?, ?, 'conversation', ?, 'm', ?, ?, ?, ?, ?)`);
  db.exec('BEGIN IMMEDIATE'); // takes the write lock first, which is the step that waits
  for (let minute = now - 30; minute <= now + 30; minute += 1) {
    const output = OUTPUT_PER_MINUTE[minute % OUTPUT_PER_MINUTE.length]!;
    [0.6, 0.3, 0.1].forEach((share, i) => {
      insert.run(minute * MINUTE + 1_000, `conv-rate-${i}`, i === 2 ? 'openai' : 'anthropic', 1_000, output * share, 1_500_000, 50_000, 0.2);
    });
  }
  db.exec('COMMIT');
  db.close();
}

/** The fonts are loaded and two frames have passed, so what a measurement reads is not on its way. */
export function steadyLayout(page: Page): Promise<void> {
  return page.evaluate(async () => {
    await document.fonts.ready;
    for (let i = 0; i < 2; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

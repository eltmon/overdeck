/** The titles of the conversations of another `OVERDECK_HOME`, such as a trial of the first day (PAN-8467). */
import { join } from 'node:path';

import { openDatabase } from '../database/driver.js';

/** Read only, oldest first. An empty list when its database does not open. */
export function readConversationTitlesOf(overdeckHome: string): string[] {
  try {
    const db = openDatabase(join(overdeckHome, 'overdeck.db'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT title, name FROM conversations WHERE cleared_to_conv_id IS NULL ORDER BY created_at').all();
      return (rows as Array<{ title: string | null; name: string }>).map((row) => row.title || row.name);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

import { beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../../../lib/database/driver.js';
import { KeptIssueRows } from '../kept-issue-rows.js';
import { API_CACHE_TABLE, putOldEntry } from './issue-rows-fixture.js';

const REPO = 'o/a';
const row = (number: number, updatedAt = '2026-12-01T00:00:00Z', title = `Issue ${number}`) => ({ id: `github-o-a-${number}`, identifier: `A-${number}`, sourceRepo: REPO, title, updatedAt });
const names = (rows: any[] | undefined) => rows?.map((issue) => issue.identifier).sort();

describe('KeptIssueRows (PAN-7559)', () => {
  let db: SqliteDatabase;
  /** What was written to issue_rows: `put <id>` and `delete <id>`. */
  let writes: string[];

  beforeEach(() => {
    db = openDatabase(':memory:');
    db.exec(API_CACHE_TABLE);
    new KeptIssueRows(db);
    db.exec(`
      CREATE TABLE writes (what TEXT);
      CREATE TRIGGER put_new AFTER INSERT ON issue_rows BEGIN INSERT INTO writes VALUES ('put ' || new.id); END;
      CREATE TRIGGER put_again AFTER UPDATE ON issue_rows BEGIN INSERT INTO writes VALUES ('put ' || new.id); END;
      CREATE TRIGGER gone AFTER DELETE ON issue_rows BEGIN INSERT INTO writes VALUES ('delete ' || old.id); END;
    `);
    writes = [];
  });

  const written = () => {
    writes = db.prepare('SELECT what FROM writes').all<{ what: string }>().map(({ what }) => what);
    db.exec('DELETE FROM writes');
    return writes;
  };
  const entries = () => db.prepare('SELECT cache_key FROM api_cache ORDER BY cache_key').all<{ cache_key: string }>().map((entry) => entry.cache_key);

  it('writes one row when one of 1,000 issues changed, also after a restart', () => {
    const open = Array.from({ length: 1_000 }, (_, i) => row(i + 1));
    const first = new KeptIssueRows(db);
    first.save(REPO, { open: { rows: open }, closed: { rows: [] } });
    expect(written()).toHaveLength(1_000);

    first.save(REPO, { open: { rows: [row(7, '2026-12-02T00:00:00Z', 'New title'), ...open.filter((issue) => issue.identifier !== 'A-7')] }, closed: { rows: [] } });
    expect(written()).toEqual(['put github-o-a-7']);

    const second = new KeptIssueRows(db);
    const kept = second.list(REPO, 'open')!.data;
    expect(kept).toHaveLength(1_000);
    expect(kept[0].title).toBe('New title');
    second.save(REPO, { open: { rows: [...kept.slice(1), row(7, '2026-12-03T00:00:00Z')] }, closed: { rows: [] } });
    expect(written()).toEqual(['put github-o-a-7']);
    second.save(REPO, { open: { rows: structuredClone(second.list(REPO, 'open')!.data) }, closed: { rows: [] } }); // a full read that finds no change
    expect(written()).toEqual([]);
    second.save(REPO, { open: { rows: [...second.list(REPO, 'open')!.data] }, closed: { rows: [] } });
    expect(written()).toEqual([]);
  });

  it('moves an issue between the lists in both directions, and deletes one that left', () => {
    const store = new KeptIssueRows(db);
    const [one, two, three, four] = [row(1), row(2), row(3), row(4)];
    store.save(REPO, { open: { rows: [one, two] }, closed: { rows: [three, four] } });
    written();
    // 1 was closed, 3 is open again, 4 is too old for the closed list.
    store.save(REPO, { open: { rows: [row(3), two] }, closed: { rows: [row(1)] } });
    expect(written().sort()).toEqual(['delete github-o-a-1', 'delete github-o-a-4', 'put github-o-a-1', 'put github-o-a-3']);
    const after = new KeptIssueRows(db);
    expect(names(after.list(REPO, 'open')?.data)).toEqual(['A-2', 'A-3']);
    expect(names(after.list(REPO, 'closed')?.data)).toEqual(['A-1']);
  });

  it('keeps the ETag and the time of a list, and leaves the other list alone', () => {
    const store = new KeptIssueRows(db);
    store.save(REPO, { open: { rows: [row(1)], etag: 'open-1' } });
    expect(new KeptIssueRows(db).list(REPO, 'closed')).toBeNull(); // never read
    store.save(REPO, { closed: { rows: [], etag: 'closed-1' } });
    store.save('o/b', { open: { rows: [{ ...row(1), id: 'github-o-b-1' }] } });
    const after = new KeptIssueRows(db);
    expect(after.list(REPO, 'open')).toEqual({ data: [row(1)], etag: 'open-1', lastFetchedAt: expect.stringMatching(/Z$/) });
    expect(after.list(REPO, 'closed')).toMatchObject({ data: [], etag: 'closed-1' }); // read, and empty
  });

  it('takes over the lists of an older version, which win over the rows, and removes them with the first save', () => {
    new KeptIssueRows(db).save(REPO, { open: { rows: [row(1), row(9)] }, closed: { rows: [] } });
    // Then an older version ran: it closed 1, found 2, and no longer had 9.
    putOldEntry(db, 'github:open:o/a', [row(2)], 'old-etag', '2026-12-05T00:00:00.000Z');
    putOldEntry(db, 'github:closed:o/a', [row(1, '2026-12-04T00:00:00Z')], undefined, '2026-12-05T00:00:00.000Z');
    putOldEntry(db, 'issue-cursors', {});
    putOldEntry(db, 'issue-polls', {}); // left behind, an older version would take the missing lists for up to date

    const store = new KeptIssueRows(db);
    expect(store.list(REPO, 'open')).toEqual({ data: [row(2)], etag: 'old-etag', lastFetchedAt: '2026-12-05T00:00:00.000Z' });
    expect(names(store.list(REPO, 'closed')?.data)).toEqual(['A-1']);
    // Only the open list is read; the closed one of the older version must not get lost.
    store.save(REPO, { open: { rows: [...store.list(REPO, 'open')!.data, row(3)] } });
    expect(entries()).toEqual(['issue-cursors']);

    const after = new KeptIssueRows(db);
    expect(names(after.list(REPO, 'open')?.data)).toEqual(['A-2', 'A-3']);
    expect(after.list(REPO, 'closed')).toMatchObject({ data: [row(1, '2026-12-04T00:00:00Z')], lastFetchedAt: '2026-12-05T00:00:00.000Z' });
  });

  it('keeps an issue that was reopened since the older version saved it', () => {
    putOldEntry(db, 'github:open:o/a', [row(1)]);
    putOldEntry(db, 'github:closed:o/a', [row(2), row(3)]);
    const store = new KeptIssueRows(db);
    const open = [row(2, '2026-12-09T00:00:00Z'), row(1)];
    store.save(REPO, { open: { rows: open } }); // a full read saves the open list before it reads the closed one
    expect(names(new KeptIssueRows(db).list(REPO, 'open')?.data)).toEqual(['A-1', 'A-2']);
    store.save(REPO, { open: { rows: open }, closed: { rows: [row(3)] } });
    const after = new KeptIssueRows(db);
    expect(after.list(REPO, 'open')?.data).toEqual(open);
    expect(names(after.list(REPO, 'closed')?.data)).toEqual(['A-3']);
  });

  it('drops the combined list and the old poll times once every repository has both lists', () => {
    putOldEntry(db, 'issue-polls', {});
    putOldEntry(db, 'issues', [row(1), { ...row(5), sourceRepo: 'o/b' }]);
    const store = new KeptIssueRows(db);
    store.save(REPO, { open: { rows: [row(1)] }, closed: { rows: [] } });
    store.dropOldEntries([REPO, 'o/b']);
    expect(entries()).toEqual(['issue-polls', 'issues']);
    store.save('o/b', { open: { rows: [] }, closed: { rows: [] } });
    store.dropOldEntries([REPO, 'o/b']);
    expect(entries()).toEqual([]);
  });

  it('gives all rows: kept ones, those of older versions, and the combined list only for the others', () => {
    putOldEntry(db, 'github:open:o/old', [{ ...row(4), sourceRepo: 'o/old' }]);
    putOldEntry(db, 'github:closed:o/old', [{ ...row(6), sourceRepo: 'o/old' }]);
    putOldEntry(db, 'issues', [row(8), { ...row(5), sourceRepo: 'o/fixture' }]);
    new KeptIssueRows(db).save(REPO, { open: { rows: [row(1)] }, closed: { rows: [row(2)] } });
    expect(names(new KeptIssueRows(db).all())).toEqual(['A-1', 'A-2', 'A-4', 'A-5', 'A-6']);
  });

  it('writes nothing and keeps the lists when a save fails', () => {
    const store = new KeptIssueRows(db);
    store.save(REPO, { open: { rows: [row(1)] }, closed: { rows: [] } });
    const broken: any = row(2);
    broken.self = broken;
    expect(() => store.save(REPO, { open: { rows: [row(3), broken] } })).toThrow();
    expect(names(store.list(REPO, 'open')?.data)).toEqual(['A-1']);
    expect(names(new KeptIssueRows(db).list(REPO, 'open')?.data)).toEqual(['A-1']);
  });

  it('clears every row', () => {
    const store = new KeptIssueRows(db);
    store.save(REPO, { open: { rows: [row(1)] }, closed: { rows: [row(2)] } });
    store.clear();
    expect(store.list(REPO, 'open')).toBeNull();
    expect(new KeptIssueRows(db).all()).toEqual([]);
  });
});

/**
 * Per-profile site settings in `overdeck.db` (PAN-6044, PRD §5.3): site permissions
 * (per profile, origin and permission), site display (per profile and site: zoom and
 * appearance) and certificate trust records (per profile, origin and error, bound to one
 * leaf fingerprint).
 *
 * Same table pattern as `tab-store.ts` and `profile-store.ts`: tables created once per
 * database handle with `runSchemaTopUp`; rows decode one at a time and a damaged row is
 * skipped with one warning per read. A trust record is unique per (profile, origin, error):
 * trusting a new fingerprint for the same triple replaces the row (Orca's "one identity
 * pinned per endpoint"). A profile keeps at most 200 trust records; inserting the 201st
 * deletes the oldest.
 */
import { randomUUID } from 'node:crypto';
import {
  BROWSER_SITE_PERMISSIONS,
  type BrowserAppearance,
  type BrowserSiteDisplayRow,
  type BrowserSitePermission,
  type BrowserSitePermissionDecision,
  type BrowserSitePermissionRow,
  type BrowserTrustedCertificate,
} from '@overdeck/contracts';
import { getOverdeckDatabase, runSchemaTopUp } from '../overdeck/infra.js';

const CREATE_STATEMENTS = [
  'CREATE TABLE IF NOT EXISTS `browser_site_permissions` (`profile_id` text NOT NULL, `origin` text NOT NULL, `permission` text NOT NULL, `decision` text NOT NULL, `updated_at` integer NOT NULL, PRIMARY KEY (`profile_id`, `origin`, `permission`))',
  'CREATE TABLE IF NOT EXISTS `browser_site_display` (`profile_id` text NOT NULL, `site` text NOT NULL, `zoom_percent` integer, `appearance` text, `updated_at` integer NOT NULL, PRIMARY KEY (`profile_id`, `site`))',
  'CREATE TABLE IF NOT EXISTS `browser_certificate_trust` (`id` text PRIMARY KEY NOT NULL, `profile_id` text NOT NULL, `origin` text NOT NULL, `error` text NOT NULL, `fingerprint256` text NOT NULL, `spki256` text NOT NULL, `issuer` text NOT NULL, `subject` text NOT NULL, `valid_to` text, `created_at` integer NOT NULL)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `browser_certificate_trust_identity` ON `browser_certificate_trust` (`profile_id`, `origin`, `error`)',
] as const;

/** The most trust records one profile keeps; the 201st insert deletes the oldest. */
export const BROWSER_TRUST_RECORDS_PER_PROFILE = 200;

type Database = ReturnType<typeof getOverdeckDatabase>;
let ensured: Database | null = null;

function database(): Database {
  const db = getOverdeckDatabase();
  if (ensured !== db) {
    for (const statement of CREATE_STATEMENTS) runSchemaTopUp(db, statement);
    ensured = db;
  }
  return db;
}

interface PermissionRow {
  readonly origin: string;
  readonly permission: string;
  readonly decision: string;
  readonly updated_at: number;
}

interface DisplayRow {
  readonly site: string;
  readonly zoom_percent: number | null;
  readonly appearance: string | null;
  readonly updated_at: number;
}

interface TrustRow {
  readonly id: string;
  readonly profile_id: string;
  readonly origin: string;
  readonly error: string;
  readonly fingerprint256: string;
  readonly spki256: string;
  readonly issuer: string;
  readonly subject: string;
  readonly valid_to: string | null;
  readonly created_at: number;
}

export interface SiteDisplayValue {
  readonly zoomPercent: number | null;
  readonly appearance: BrowserAppearance | null;
}

export interface TrustInput {
  readonly profileId: string;
  readonly origin: string;
  readonly error: string;
  readonly fingerprint256: string;
  /** Base64 SHA-256 of the SubjectPublicKeyInfo; partitions launch with these (Chromium's SPKI list). */
  readonly spki256: string;
  readonly issuer: string;
  readonly subject: string;
  readonly validTo: string | null;
}

export interface SiteStore {
  readonly listPermissions: (profileId: string) => Promise<BrowserSitePermissionRow[]>;
  readonly getPermission: (
    profileId: string,
    origin: string,
    permission: BrowserSitePermission,
  ) => Promise<BrowserSitePermissionDecision | null>;
  readonly setPermission: (
    profileId: string,
    origin: string,
    permission: BrowserSitePermission,
    decision: BrowserSitePermissionDecision,
  ) => Promise<void>;
  readonly deletePermission: (profileId: string, origin: string, permission: BrowserSitePermission) => Promise<void>;
  readonly listDisplay: (profileId: string) => Promise<BrowserSiteDisplayRow[]>;
  readonly getDisplay: (profileId: string, site: string) => Promise<SiteDisplayValue | null>;
  /** Writes the site's zoom and appearance; both null deletes the row. */
  readonly setDisplay: (profileId: string, site: string, value: SiteDisplayValue) => Promise<void>;
  readonly listTrust: (profileId: string) => Promise<BrowserTrustedCertificate[]>;
  readonly findTrust: (profileId: string, origin: string, error: string) => Promise<BrowserTrustedCertificate | null>;
  /** Inserts or replaces the record for (profile, origin, error) and enforces the per-profile cap. */
  readonly insertTrust: (input: TrustInput) => Promise<BrowserTrustedCertificate>;
  /** The record with this id and its profile, or null. */
  readonly getTrustById: (id: string) => Promise<{ readonly profileId: string; readonly record: BrowserTrustedCertificate } | null>;
  /** Deletes one record; returns it, or null when the profile has no record with that id. */
  readonly deleteTrust: (profileId: string, id: string) => Promise<BrowserTrustedCertificate | null>;
  /** Deletes every trust record of a profile; returns how many there were. */
  readonly deleteTrustForProfile: (profileId: string) => Promise<number>;
  /** Deletes the profile's rows in the three site tables (`ProfileStore.deleteProfileRows` covers all five). */
  readonly deleteProfileSiteRows: (profileId: string) => Promise<void>;
}

export interface SiteStoreOptions {
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  readonly newId?: () => string;
}

const DECISIONS: readonly string[] = ['allow', 'block'];
const APPEARANCES: readonly string[] = ['system', 'light', 'dark'];
const iso = (ms: number) => new Date(ms).toISOString();

function decodePermission(row: PermissionRow): BrowserSitePermissionRow {
  if (!(BROWSER_SITE_PERMISSIONS as readonly string[]).includes(row.permission)) throw new Error(`unknown permission ${row.permission}`);
  if (!DECISIONS.includes(row.decision)) throw new Error(`unknown decision ${row.decision}`);
  return {
    origin: row.origin,
    permission: row.permission as BrowserSitePermission,
    decision: row.decision as BrowserSitePermissionDecision,
    updatedAt: iso(row.updated_at),
  };
}

function decodeDisplay(row: DisplayRow): BrowserSiteDisplayRow {
  if (row.zoom_percent !== null && !Number.isInteger(row.zoom_percent)) throw new Error('zoom_percent is not an integer');
  if (row.appearance !== null && !APPEARANCES.includes(row.appearance)) throw new Error(`unknown appearance ${row.appearance}`);
  return {
    site: row.site,
    zoomPercent: row.zoom_percent,
    appearance: row.appearance as BrowserAppearance | null,
    updatedAt: iso(row.updated_at),
  };
}

function decodeTrust(row: TrustRow): BrowserTrustedCertificate {
  if (typeof row.fingerprint256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.fingerprint256)) {
    throw new Error('fingerprint256 is not a SHA-256 hex digest');
  }
  if (typeof row.created_at !== 'number') throw new Error('created_at is not a number');
  if (typeof row.spki256 !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(row.spki256)) throw new Error('spki256 is not a base64 SHA-256 digest');
  return {
    id: row.id,
    origin: row.origin,
    error: row.error,
    fingerprint256: row.fingerprint256,
    spki256: row.spki256,
    issuer: row.issuer,
    subject: row.subject,
    validTo: row.valid_to,
    createdAt: iso(row.created_at),
  };
}

const defaultWarn = (message: string) => console.warn(message);

export function createSqliteSiteStore(options: SiteStoreOptions = {}): SiteStore {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? defaultWarn;
  const newId = options.newId ?? (() => `c-${randomUUID()}`);

  /** Decodes rows one at a time; damaged rows are skipped with one warning. */
  function decodeRows<Row, Out>(table: string, rows: readonly Row[], decode: (row: Row) => Out, label: (row: Row) => string): Out[] {
    const out: Out[] = [];
    const skipped: string[] = [];
    for (const row of rows) {
      try {
        out.push(decode(row));
      } catch (error) {
        skipped.push(`${label(row)} (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (skipped.length > 0) warn(`[browser] skipped damaged ${table} rows: ${skipped.join(', ')}`);
    return out;
  }

  const trustRows = (profileId: string) =>
    decodeRows(
      'browser_certificate_trust',
      database()
        .prepare('SELECT * FROM browser_certificate_trust WHERE profile_id = ? ORDER BY created_at, id')
        .all(profileId) as TrustRow[],
      decodeTrust,
      (row) => row.id,
    );

  return {
    listPermissions: async (profileId) =>
      decodeRows(
        'browser_site_permissions',
        database()
          .prepare('SELECT * FROM browser_site_permissions WHERE profile_id = ? ORDER BY origin, permission')
          .all(profileId) as PermissionRow[],
        decodePermission,
        (row) => `${row.origin} ${row.permission}`,
      ),
    getPermission: async (profileId, origin, permission) => {
      const row = database()
        .prepare('SELECT * FROM browser_site_permissions WHERE profile_id = ? AND origin = ? AND permission = ?')
        .get(profileId, origin, permission) as PermissionRow | undefined;
      if (row === undefined) return null;
      return decodeRows('browser_site_permissions', [row], decodePermission, (r) => `${r.origin} ${r.permission}`)[0]?.decision ?? null;
    },
    setPermission: async (profileId, origin, permission, decision) => {
      database()
        .prepare(
          `INSERT INTO browser_site_permissions (profile_id, origin, permission, decision, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (profile_id, origin, permission) DO UPDATE SET decision = excluded.decision, updated_at = excluded.updated_at`,
        )
        .run(profileId, origin, permission, decision, now());
    },
    deletePermission: async (profileId, origin, permission) => {
      database()
        .prepare('DELETE FROM browser_site_permissions WHERE profile_id = ? AND origin = ? AND permission = ?')
        .run(profileId, origin, permission);
    },
    listDisplay: async (profileId) =>
      decodeRows(
        'browser_site_display',
        database().prepare('SELECT * FROM browser_site_display WHERE profile_id = ? ORDER BY site').all(profileId) as DisplayRow[],
        decodeDisplay,
        (row) => row.site,
      ),
    getDisplay: async (profileId, site) => {
      const row = database()
        .prepare('SELECT * FROM browser_site_display WHERE profile_id = ? AND site = ?')
        .get(profileId, site) as DisplayRow | undefined;
      if (row === undefined) return null;
      const decoded = decodeRows('browser_site_display', [row], decodeDisplay, (r) => r.site)[0];
      return decoded === undefined ? null : { zoomPercent: decoded.zoomPercent, appearance: decoded.appearance };
    },
    setDisplay: async (profileId, site, value) => {
      if (value.zoomPercent === null && value.appearance === null) {
        database().prepare('DELETE FROM browser_site_display WHERE profile_id = ? AND site = ?').run(profileId, site);
        return;
      }
      database()
        .prepare(
          `INSERT INTO browser_site_display (profile_id, site, zoom_percent, appearance, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (profile_id, site) DO UPDATE SET zoom_percent = excluded.zoom_percent, appearance = excluded.appearance, updated_at = excluded.updated_at`,
        )
        .run(profileId, site, value.zoomPercent, value.appearance, now());
    },
    listTrust: async (profileId) => trustRows(profileId),
    findTrust: async (profileId, origin, error) => {
      const row = database()
        .prepare('SELECT * FROM browser_certificate_trust WHERE profile_id = ? AND origin = ? AND error = ?')
        .get(profileId, origin, error) as TrustRow | undefined;
      if (row === undefined) return null;
      return decodeRows('browser_certificate_trust', [row], decodeTrust, (r) => r.id)[0] ?? null;
    },
    insertTrust: async (input) => {
      const db = database();
      const id = newId();
      const createdAt = now();
      db.transaction(() => {
        db.prepare('DELETE FROM browser_certificate_trust WHERE profile_id = ? AND origin = ? AND error = ?').run(
          input.profileId,
          input.origin,
          input.error,
        );
        db.prepare(
          `INSERT INTO browser_certificate_trust (id, profile_id, origin, error, fingerprint256, spki256, issuer, subject, valid_to, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, input.profileId, input.origin, input.error, input.fingerprint256, input.spki256, input.issuer, input.subject, input.validTo, createdAt);
        db.prepare(
          `DELETE FROM browser_certificate_trust WHERE profile_id = ? AND id NOT IN (
             SELECT id FROM browser_certificate_trust WHERE profile_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
           )`,
        ).run(input.profileId, input.profileId, BROWSER_TRUST_RECORDS_PER_PROFILE);
      })();
      return {
        id,
        origin: input.origin,
        error: input.error,
        fingerprint256: input.fingerprint256,
        spki256: input.spki256,
        issuer: input.issuer,
        subject: input.subject,
        validTo: input.validTo,
        createdAt: iso(createdAt),
      };
    },
    getTrustById: async (id) => {
      const row = database().prepare('SELECT * FROM browser_certificate_trust WHERE id = ?').get(id) as TrustRow | undefined;
      if (row === undefined) return null;
      const record = decodeRows('browser_certificate_trust', [row], decodeTrust, (r) => r.id)[0];
      return record === undefined ? null : { profileId: row.profile_id, record };
    },
    deleteTrust: async (profileId, id) => {
      const db = database();
      const row = db.prepare('SELECT * FROM browser_certificate_trust WHERE profile_id = ? AND id = ?').get(profileId, id) as
        | TrustRow
        | undefined;
      if (row === undefined) return null;
      db.prepare('DELETE FROM browser_certificate_trust WHERE profile_id = ? AND id = ?').run(profileId, id);
      return decodeRows('browser_certificate_trust', [row], decodeTrust, (r) => r.id)[0] ?? null;
    },
    deleteTrustForProfile: async (profileId) =>
      Number(database().prepare('DELETE FROM browser_certificate_trust WHERE profile_id = ?').run(profileId).changes),
    deleteProfileSiteRows: async (profileId) => {
      const db = database();
      db.transaction(() => {
        db.prepare('DELETE FROM browser_site_permissions WHERE profile_id = ?').run(profileId);
        db.prepare('DELETE FROM browser_site_display WHERE profile_id = ?').run(profileId);
        db.prepare('DELETE FROM browser_certificate_trust WHERE profile_id = ?').run(profileId);
      })();
    },
  };
}

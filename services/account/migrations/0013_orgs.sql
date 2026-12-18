-- PAN-2608: organizations (teams), durable membership, access and invitations.
-- Timestamps are INTEGER milliseconds. Secrets are SHA-256 hex.
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.
CREATE TABLE orgs (
  org_id       TEXT PRIMARY KEY,                -- crypto.randomUUID()
  name         TEXT NOT NULL,                   -- 1..80 chars, trimmed
  created_by   TEXT NOT NULL,                   -- users.user_id
  created_at   INTEGER NOT NULL,
  dissolved_at INTEGER
);

CREATE TABLE org_members (
  org_id    TEXT NOT NULL REFERENCES orgs(org_id),
  user_id   TEXT NOT NULL,
  org_role  TEXT NOT NULL CHECK (org_role IN ('owner', 'admin', 'member')),
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX org_members_user ON org_members (user_id);

CREATE TABLE org_projects (
  project_id    TEXT PRIMARY KEY,               -- crypto.randomUUID(), stable across machines
  org_id        TEXT NOT NULL REFERENCES orgs(org_id),
  name          TEXT NOT NULL,                  -- display name, 1..80 chars
  repo          TEXT,                           -- optional 'owner/name' hint, display only
  registered_by TEXT NOT NULL,
  registered_at INTEGER NOT NULL
);
CREATE INDEX org_projects_org ON org_projects (org_id);

CREATE TABLE org_access (
  org_id      TEXT NOT NULL REFERENCES orgs(org_id),
  user_id     TEXT NOT NULL,
  scope       TEXT NOT NULL CHECK (scope IN ('instance', 'project')),
  project_id  TEXT NOT NULL DEFAULT '',          -- '' for scope 'instance'
  access_role TEXT NOT NULL CHECK (access_role IN ('owner', 'editor', 'viewer')),
  set_at      INTEGER NOT NULL,
  PRIMARY KEY (org_id, user_id, scope, project_id),
  CHECK ((scope = 'instance' AND project_id = '') OR (scope = 'project' AND project_id <> ''))
);

CREATE TABLE org_invitations (
  invitation_id      TEXT PRIMARY KEY,           -- crypto.randomUUID(), safe to show
  code_hash          TEXT NOT NULL UNIQUE,       -- sha256 hex of odi_<64 hex>
  org_id             TEXT NOT NULL REFERENCES orgs(org_id),
  project_id         TEXT NOT NULL,              -- the org project the invitee's machine links to
  invitee_github_id  INTEGER NOT NULL,
  org_role           TEXT NOT NULL CHECK (org_role IN ('admin', 'member')),
  access_scope       TEXT CHECK (access_scope IN ('instance', 'project')),
  access_role        TEXT CHECK (access_role IN ('owner', 'editor', 'viewer')),
  created_by         TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  expires_at         INTEGER NOT NULL,           -- created_at + 604800000 (seven days)
  accepted_at        INTEGER,
  accepted_by        TEXT,
  revoked_at         INTEGER,
  CHECK ((access_scope IS NULL) = (access_role IS NULL))
);
CREATE INDEX org_invitations_org ON org_invitations (org_id);
CREATE INDEX org_invitations_invitee ON org_invitations (invitee_github_id);

CREATE TABLE org_events (
  event_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id     TEXT NOT NULL,
  at         INTEGER NOT NULL,
  actor_id   TEXT NOT NULL,                     -- users.user_id
  action     TEXT NOT NULL CHECK (action IN (
               'org.created', 'project.registered', 'invitation.created', 'invitation.revoked',
               'invitation.accepted', 'member.role_changed', 'member.removed', 'member.left',
               'access.set', 'access.removed', 'owner.promoted')),
  subject_id TEXT,                              -- users.user_id the event is about, if any
  detail     TEXT NOT NULL DEFAULT '{}'          -- JSON: role names, project_id, invitation_id, never a code
);
CREATE INDEX org_events_org ON org_events (org_id, event_id);

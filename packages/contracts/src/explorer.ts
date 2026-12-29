// File explorer contracts (PAN-5183). Payload and result schemas for the 14
// pan.explorer* RPC methods. The Rpc definitions themselves live in rpc.ts.
//
// Paths in payloads and results are root-relative POSIX paths: no leading
// "/", no "." or ".." segments, no empty segments. "" names the root itself.
import { Schema } from "effect"

// ─── Shared ───────────────────────────────────────────────────────────────────

/** "project:<key>", "issue:<id>" or "workspace:<id>", or "knowledge:<projectKey>" (a read-only OKF bundle, PAN-6388). Only the file read and the download also take "outside:<folder>" (PAN-7858). */
export const ExplorerRootId = Schema.String
export type ExplorerRootId = typeof ExplorerRootId.Type

export const ExplorerEntryKind = Schema.Literals(["file", "dir", "symlink"])
export type ExplorerEntryKind = typeof ExplorerEntryKind.Type

export const ExplorerEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  kind: ExplorerEntryKind,
  size: Schema.optional(Schema.Number),
  mtimeMs: Schema.Number,
  ignored: Schema.Boolean,
})
export type ExplorerEntry = typeof ExplorerEntry.Type

/** Result shared by create, rename and copy. */
export const ExplorerEntryResult = Schema.Struct({
  entry: ExplorerEntry,
})
export type ExplorerEntryResult = typeof ExplorerEntryResult.Type

// ─── List and read ────────────────────────────────────────────────────────────

export const ExplorerListDirInput = Schema.Struct({
  rootId: ExplorerRootId,
  path: Schema.String,
})
export type ExplorerListDirInput = typeof ExplorerListDirInput.Type

export const ExplorerListDirResult = Schema.Struct({
  entries: Schema.Array(ExplorerEntry),
  truncated: Schema.Boolean,
  absPath: Schema.String,
})
export type ExplorerListDirResult = typeof ExplorerListDirResult.Type

/** `HEAD`, a 40-hex SHA-1 commit id, or a 64-hex SHA-256 commit id. */
export const EXPLORER_READ_REF_PATTERN = /^(?:HEAD|[0-9a-f]{40}|[0-9a-f]{64})$/

export const ExplorerReadRef = Schema.String.check(Schema.isPattern(EXPLORER_READ_REF_PATTERN))
export type ExplorerReadRef = typeof ExplorerReadRef.Type

/** True for a 40- or 64-hex commit id; false for `HEAD` or anything else. */
export function isFullCommitId(ref: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref)
}

/** The first 7 characters of a full commit id; any other ref (e.g. `HEAD`) unchanged. */
export function shortCommitId(ref: string): string {
  return isFullCommitId(ref) ? ref.slice(0, 7) : ref
}

export const ExplorerReadFileInput = Schema.Struct({
  rootId: ExplorerRootId,
  path: Schema.String,
  ref: Schema.optional(ExplorerReadRef),
})
export type ExplorerReadFileInput = typeof ExplorerReadFileInput.Type

export const ExplorerReadFileResult = Schema.Struct({
  kind: Schema.Literals(["text", "binary", "large-text"]),
  text: Schema.optional(Schema.String),
  size: Schema.Number,
  mtimeMs: Schema.Number,
  signature: Schema.String,
  lang: Schema.String,
  writable: Schema.Boolean,
})
export type ExplorerReadFileResult = typeof ExplorerReadFileResult.Type

// ─── Write-side file operations ───────────────────────────────────────────────

export const ExplorerWriteFileInput = Schema.Struct({
  rootId: ExplorerRootId,
  path: Schema.String,
  text: Schema.String,
  expectedSignature: Schema.NullOr(Schema.String),
  allowMissing: Schema.Boolean,
})
export type ExplorerWriteFileInput = typeof ExplorerWriteFileInput.Type

export const ExplorerWriteFileResult = Schema.Struct({
  signature: Schema.String,
  mtimeMs: Schema.Number,
})
export type ExplorerWriteFileResult = typeof ExplorerWriteFileResult.Type

export const ExplorerCreateInput = Schema.Struct({
  rootId: ExplorerRootId,
  path: Schema.String,
  kind: Schema.Literals(["file", "dir"]),
})
export type ExplorerCreateInput = typeof ExplorerCreateInput.Type

export const ExplorerRenameInput = Schema.Struct({
  rootId: ExplorerRootId,
  from: Schema.String,
  to: Schema.String,
})
export type ExplorerRenameInput = typeof ExplorerRenameInput.Type

export const ExplorerCopyInput = Schema.Struct({
  rootId: ExplorerRootId,
  from: Schema.String,
  to: Schema.String,
})
export type ExplorerCopyInput = typeof ExplorerCopyInput.Type

export const ExplorerDeleteInput = Schema.Struct({
  rootId: ExplorerRootId,
  paths: Schema.Array(Schema.String),
})
export type ExplorerDeleteInput = typeof ExplorerDeleteInput.Type

export const ExplorerDeleteResult = Schema.Struct({
  trashIds: Schema.Array(Schema.String),
})
export type ExplorerDeleteResult = typeof ExplorerDeleteResult.Type

export const ExplorerRestoreInput = Schema.Struct({
  rootId: ExplorerRootId,
  trashId: Schema.String,
})
export type ExplorerRestoreInput = typeof ExplorerRestoreInput.Type

export const ExplorerRestoreResult = Schema.Struct({
  path: Schema.String,
})
export type ExplorerRestoreResult = typeof ExplorerRestoreResult.Type

// ─── Git ──────────────────────────────────────────────────────────────────────

export const ExplorerGitFileStatus = Schema.Literals(["untracked", "added", "modified", "deleted", "renamed", "conflicted"])
export type ExplorerGitFileStatus = typeof ExplorerGitFileStatus.Type

export const ExplorerGitCommittedStatus = Schema.Literals(["added", "modified", "deleted", "renamed"])
export type ExplorerGitCommittedStatus = typeof ExplorerGitCommittedStatus.Type

export const ExplorerGitStatusInput = Schema.Struct({
  rootId: ExplorerRootId,
})
export type ExplorerGitStatusInput = typeof ExplorerGitStatusInput.Type

export const ExplorerGitStatusEntry = Schema.Struct({
  path: Schema.String,
  status: ExplorerGitFileStatus,
  staged: Schema.Boolean,
})
export type ExplorerGitStatusEntry = typeof ExplorerGitStatusEntry.Type

export const ExplorerGitCommittedEntry = Schema.Struct({
  path: Schema.String,
  status: ExplorerGitCommittedStatus,
})
export type ExplorerGitCommittedEntry = typeof ExplorerGitCommittedEntry.Type

export const ExplorerGitStatusResult = Schema.Struct({
  entries: Schema.Array(ExplorerGitStatusEntry),
  committed: Schema.Array(ExplorerGitCommittedEntry),
  branch: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
})
export type ExplorerGitStatusResult = typeof ExplorerGitStatusResult.Type

export const ExplorerGitStageInput = Schema.Struct({
  rootId: ExplorerRootId,
  paths: Schema.Array(Schema.String),
  action: Schema.Literals(["stage", "unstage", "discard"]),
})
export type ExplorerGitStageInput = typeof ExplorerGitStageInput.Type

export const ExplorerGitStageResult = Schema.Struct({
  trashIds: Schema.Array(Schema.String),
})
export type ExplorerGitStageResult = typeof ExplorerGitStageResult.Type

// ─── Search ───────────────────────────────────────────────────────────────────

export const ExplorerSearchFilesInput = Schema.Struct({
  rootId: ExplorerRootId,
  query: Schema.String,
  limit: Schema.Number,
})
export type ExplorerSearchFilesInput = typeof ExplorerSearchFilesInput.Type

export const ExplorerSearchFilesResult = Schema.Struct({
  paths: Schema.Array(Schema.String),
})
export type ExplorerSearchFilesResult = typeof ExplorerSearchFilesResult.Type

export const ExplorerSearchContentInput = Schema.Struct({
  rootId: ExplorerRootId,
  query: Schema.String,
  scopePath: Schema.optional(Schema.String),
  regex: Schema.Boolean,
  caseSensitive: Schema.Boolean,
  limit: Schema.Number,
})
export type ExplorerSearchContentInput = typeof ExplorerSearchContentInput.Type

export const ExplorerSearchContentMatch = Schema.Struct({
  path: Schema.String,
  line: Schema.Number,
  column: Schema.Number,
  preview: Schema.String,
})
export type ExplorerSearchContentMatch = typeof ExplorerSearchContentMatch.Type

export const ExplorerSearchContentResult = Schema.Struct({
  matches: Schema.Array(ExplorerSearchContentMatch),
  truncated: Schema.Boolean,
})
export type ExplorerSearchContentResult = typeof ExplorerSearchContentResult.Type

// ─── Watch ────────────────────────────────────────────────────────────────────

/** An `overflow` event has `path: ""`: the client re-lists everything it shows. */
export const ExplorerWatchEvent = Schema.Struct({
  kind: Schema.Literals(["create", "update", "delete", "rename", "overflow"]),
  path: Schema.String,
  oldPath: Schema.optional(Schema.String),
  isDirectory: Schema.optional(Schema.Boolean),
})
export type ExplorerWatchEvent = typeof ExplorerWatchEvent.Type

export const ExplorerWatchInput = Schema.Struct({
  rootId: ExplorerRootId,
})
export type ExplorerWatchInput = typeof ExplorerWatchInput.Type

/** One element of the pan.explorerWatch stream. */
export const ExplorerWatchBatch = Schema.Struct({
  events: Schema.Array(ExplorerWatchEvent),
})
export type ExplorerWatchBatch = typeof ExplorerWatchBatch.Type

// ─── Edit workspace ───────────────────────────────────────────────────────────

export const ExplorerBeginEditInput = Schema.Struct({
  projectKey: Schema.String,
  forceNew: Schema.Boolean,
})
export type ExplorerBeginEditInput = typeof ExplorerBeginEditInput.Type

export const ExplorerBeginEditResult = Schema.Struct({
  rootId: ExplorerRootId,
  workspaceId: Schema.String,
  name: Schema.String,
  branch: Schema.String,
  path: Schema.String,
  created: Schema.Boolean,
})
export type ExplorerBeginEditResult = typeof ExplorerBeginEditResult.Type

/** A file or folder in a root, for its portable code link (PAN-6657). */
export const ExplorerCodeLinkInput = Schema.Struct({
  rootId: ExplorerRootId,
  path: Schema.String,
  line: Schema.optional(Schema.Number),
  column: Schema.optional(Schema.Number),
})
export type ExplorerCodeLinkInput = typeof ExplorerCodeLinkInput.Type

/** The portable link, its repo key and repo-relative path, and why other checkouts may differ. */
export const ExplorerCodeLinkResult = Schema.Struct({
  url: Schema.String,
  repo: Schema.String,
  path: Schema.String,
  ref: Schema.optional(Schema.String),
  warnings: Schema.Array(Schema.Literals(["untracked", "unpushed"])),
})
export type ExplorerCodeLinkResult = typeof ExplorerCodeLinkResult.Type

/** An explorer edit workspace, as GET /api/explorer/edit-workspaces/:workspaceId reports it (PAN-5191). */
export interface EditWorkspaceInfo {
  id: string
  /** 'workspace:<id>' */
  rootId: string
  /** 'edit-1113-1405' */
  name: string
  /** 'scratch/edit-1113-1405' */
  branch: string
  projectKey: string
  defaultBranch: string
  path: string
}

/** Whether an edit workspace can open a PR or use the pipeline, and why not (PAN-5191). */
export interface EditWorkspaceSupport { available: boolean; reason: string | null }

/** An edit workspace's PR with its merge verdict (PAN-5191 D-F7). */
export interface EditWorkspacePr {
  url: string
  number: number
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  /** MERGEABLE | CONFLICTING | UNKNOWN */
  mergeable: string
  /** CLEAN | DIRTY | BLOCKED | ... */
  mergeStateStatus: string
  headSha: string
  canMerge: boolean
  /** D-F7 text; null when canMerge. */
  reason: string | null
  /**
   * True when canMerge and GitHub reports CLEAN or HAS_HOOKS. False for UNSTABLE
   * (a pending or failing non-required check) and whenever canMerge is false (PAN-5391).
   */
  checksPassing: boolean
}

export interface EditWorkspaceStatus {
  workspace: EditWorkspaceInfo
  pr: EditWorkspacePr | null
  /** True when the PR is open and the edit branch's HEAD is not its head commit. */
  unpushedCommits: boolean
  prSupport: EditWorkspaceSupport
  pipelineSupport: EditWorkspaceSupport
}

export interface EditWorkspaceCreatePrInput { mode: 'direct' | 'pipeline'; title: string; body: string; draft: boolean }

export type EditWorkspaceCreatePrResult =
  | { mode: 'direct'; url: string; number: number; created: boolean }
  | { mode: 'pipeline'; issueId: string; issueUrl: string; prUrl: string; prNumber: number }

/** One file of what an edit workspace will land (PAN-5290 C-D5). Binary files count 0/0 with binary: true. */
export interface EditWorkspaceChangedFile {
  path: string
  status: 'A' | 'M' | 'D'
  additions: number
  deletions: number
  binary: boolean
}

/** GET /api/explorer/edit-workspaces/:workspaceId/changes (PAN-5290 C-D5). */
export interface EditWorkspaceChanges {
  /** The merge base with origin/<default branch>, or 'HEAD' when there is none. */
  base: string
  files: EditWorkspaceChangedFile[]
  additions: number
  deletions: number
  /** Paths with uncommitted changes (untracked included). */
  uncommittedPaths: string[]
}

// ─── Errors ───────────────────────────────────────────────────────────────────

/** Values of PanRpcError.code that explorer methods return. */
export const EXPLORER_ERROR_CODES = [
  "ROOT_NOT_FOUND",
  "PATH_OUTSIDE_ROOT",
  "PATH_IN_GIT_DIR",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "DISK_CONFLICT",
  "EDIT_WORKSPACE_REQUIRED",
  "FILE_TOO_LARGE",
  "NOT_A_GIT_REPO",
  "REF_NOT_FOUND",
  "NOTHING_TO_COMMIT",
  "NOT_IMPLEMENTED",
  "INVALID_QUERY",
  "INVALID_TARGET",
  "OUTSIDE_NOT_ALLOWED",
  "EXPLORER_FAILED",
] as const
export type ExplorerErrorCode = (typeof EXPLORER_ERROR_CODES)[number]

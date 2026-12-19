/**
 * Shared types and limits for the architecture-map generator behind
 * `pan map generate` (PAN-6712). Types and constants only.
 */

export type LayoutKind = 'npm-workspaces' | 'pnpm-workspaces' | 'gradle' | 'maven';

export interface DetectedPackage {
  /** Repo-relative, no trailing slash, never ''. */
  dir: string;
  /** npm `name`, Gradle path without the leading ':' (`a:b`), or Maven artifactId. */
  name: string;
  layout: LayoutKind;
}

/** A dependency a build file declares between two packages of one repo (Gradle, Maven). */
export interface DetectedDependency {
  fromDir: string;
  toDir: string;
}

export interface LayoutResult {
  packages: DetectedPackage[];
  dependencies: DetectedDependency[];
  warnings: string[];
}

/** Reads a tracked file's text by repo-relative path; null when absent or too large. */
export type ReadText = (path: string) => Promise<string | null>;

export interface RepoScan {
  key: string;
  dir: string;
  /** Tracked files, sorted; null when the checkout is missing or not a git repo. */
  files: string[] | null;
  /** `name` of the root package.json, when there is one. */
  rootName: string | null;
  packages: DetectedPackage[];
  dependencies: DetectedDependency[];
}

/** Where a box sits: its repo and package dir ('' for the root box). */
export interface BoxRef {
  repo: string;
  dir: string;
  boxId: string;
  jsName: string | null;
}

export type BoxOf = (repo: string, path: string) => string | null;

export interface GeneratedEdge {
  from: string;
  to: string;
  label: string;
}

export const MAX_SCANNED_FILES_PER_REPO = 20_000;
export const MAX_SOURCE_BYTES = 1024 * 1024;
export const MAX_READS_IN_FLIGHT = 16;

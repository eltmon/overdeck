/**
 * The shape of a known skill pack entry. A leaf module: `adapters.ts` holds the entries and re-exports
 * these types, and the entry files it spreads in (`known-frontend.ts`) import them without a cycle.
 */
export type PackAdapterId = 'plain' | 'claude-plugin' | 'deft-readonly' | 'gstack-runtime' | 'npm-packages';

export interface KnownPack {
  id: string;
  /** A git url, or `npm:<package or @scope/*>` for an `npm-packages` pack. */
  url?: string;
  adapter?: PackAdapterId;
  /** Directory the `plain` adapter scans instead of `skills/`, relative to the plugin root. */
  skillsRoot?: string;
  /** Repo-relative dir that holds the plugin (manifest, skills, agents, hooks, LICENSE); default the repo root. */
  pluginRoot?: string;
  /** Ref `pan skills pack add <id>` pins when --ref is omitted (a tag, branch or 40-hex commit). */
  ref?: string;
  /** Plugin-root-relative files or dirs the mount copies next to skills/ (reference docs skills link to). */
  mountExtras?: readonly string[];
  optIn?: readonly string[];
  /** One-line statement of what leaves the machine, shown on the pack row. */
  disclosure?: string;
  /** Human name shown on the pack row when it differs from the id (PAN-6152). */
  displayName?: string;
  /** Who wrote the upstream skills, as people search for them (PAN-6152). */
  author?: string;
  /** Other names people search for; also accepted as the pack id by add_skills (PAN-6152). */
  aliases?: readonly string[];
  /** One line of what the pack holds, shown on the pack row (PAN-6152). */
  summary?: string;
  /** Plugin-root-relative dirs the skill scan skips (archived copies). */
  skillsExclude?: readonly string[];
  /**
   * Repo-relative paths `git archive` receives (PAN-5464): extraction holds only these, plus the
   * capability-probe paths, that exist at the commit. Never combined with `pluginRoot`.
   */
  archivePaths?: readonly string[];
  /** A skill whose SKILL.md sits at the repo root (PAN-5464): its name and the root files and dirs it mounts. */
  rootSkill?: RootSkill;
  /** Mount transform for a pack whose adapter has none (PAN-5464 D-10): 'video-use' adds its host notice. */
  mountTransform?: 'video-use';
  /** MCP servers the maker names only in prose (PAN-7837 D-5): remote https servers, by server name. */
  mcpServers?: Readonly<Record<string, KnownPackMcpServer>>;
  /** Shown as the license when the pack holds no license file (PAN-7837 D-4). */
  licenseNote?: string;
}

/** An MCP server a known pack declares because its repository ships no file Overdeck can read (PAN-7837 D-5). */
export interface KnownPackMcpServer {
  url: string;
  /** Set when the server answers only with the user's API key (PAN-7837 D-7). */
  apiKey?: PackApiKeySlot;
}

/** Where a pack server's API key is stored, how it is sent, and what a person needs to get one. */
export interface PackApiKeySlot {
  /** The name under `api_keys` in config.yaml. */
  slot: 'stitch';
  header: string;
  label: string;
  getKeyUrl: string;
}

export interface RootSkill {
  name: string;
  paths: readonly string[];
}

/**
 * Names from before the Panopticon → Overdeck rename (PAN-1964, PAN-6230).
 * Each constant names state an old install may still have, which current code
 * recognises in order to migrate, prune or deny it. The legacy-name guard
 * (scripts/lint-overdeck-boundaries.sh, check 5) allows the old word in no
 * other TypeScript source file. Import nothing here.
 */
/** `~/.panopticon`: the pre-rename home directory (old Pi agent sessions are read from `<it>/agents`). */
export const LEGACY_HOME_DIRNAME = '.panopticon';
/** The pre-rename database file name; agent isolation still denies it. */
export const LEGACY_DB_FILENAME = 'panopticon.db';
/** Path segment of hook scripts the old install registered in Claude settings. */
export const LEGACY_HOOK_BIN_SEGMENT = 'panopticon/bin';
/** Context-block markers the old install wrote into CLAUDE.md / AGENTS.md. */
export const LEGACY_CONTEXT_BEGIN_MARKER = '<!-- BEGIN PANOPTICON CONTEXT';
export const LEGACY_CONTEXT_END_MARKER = '<!-- END PANOPTICON CONTEXT -->';
/** The GitHub App slug used before the rename (the bot login was `<slug>[bot]`). */
export const LEGACY_GITHUB_APP_SLUG = 'panopticon-agent';

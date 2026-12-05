/**
 * Raw `agents.isolation:` block in ~/.overdeck/config.yaml (PAN-5754 D-2).
 * Global layer only: `stripProjectSecurity` drops it from `.pan.yaml`.
 */
export interface AgentIsolationConfig {
  /** Master switch. Default true; false launches every agent unisolated, as before PAN-5754. */
  enabled?: boolean;
  /** Leave the Docker socket reachable from an isolated agent's sandbox. Default false. */
  allow_docker?: boolean;
  /** Extra writable paths for isolated agents. Absolute or `~`-prefixed; relative paths are dropped. */
  allow_write?: string[];
}

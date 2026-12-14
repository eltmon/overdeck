/**
 * Raw `integrations:` block in ~/.overdeck/config.yaml (PAN-6147). Global layer only:
 * `stripProjectSecurity` drops it from a project file, because whether a Linear user can start
 * agents on this machine is the operator's call.
 */
export interface YamlIntegrationsConfig {
  linear?: { delegation?: boolean };
}

export interface NormalizedIntegrationsConfig {
  linear: { delegation: boolean };
}

export const DEFAULT_NORMALIZED_INTEGRATIONS: NormalizedIntegrationsConfig = { linear: { delegation: false } };

/** Fold one layer; a non-mapping block or a non-boolean `delegation` throws at load, like `computer_use`. */
export function normalizeIntegrationsConfig(
  raw: YamlIntegrationsConfig | null | undefined,
  current: NormalizedIntegrationsConfig,
): NormalizedIntegrationsConfig {
  if (raw === null || raw === undefined) return current;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config.yaml: integrations must be a mapping');
  }
  const linear = raw.linear;
  if (linear === null || linear === undefined) return current;
  if (typeof linear !== 'object' || Array.isArray(linear)) {
    throw new Error('config.yaml: integrations.linear must be a mapping');
  }
  if (linear.delegation === undefined) return current;
  if (typeof linear.delegation !== 'boolean') {
    throw new Error(
      `config.yaml: integrations.linear.delegation must be true or false (got: ${String(linear.delegation)})`,
    );
  }
  return { ...current, linear: { ...current.linear, delegation: linear.delegation } };
}

/** Raw `delegation_log:` block in ~/.overdeck/config.yaml (PAN-8211). Global layer only. */
export interface YamlDelegationLogConfig {
  /** Keep the whole task text too, without secrets. */
  full_text?: boolean;
  /** Days a record and its text are kept. */
  retention_days?: number;
}

export interface NormalizedDelegationLogConfig {
  fullText: boolean;
  retentionDays: number;
}

export const MAX_DELEGATION_RETENTION_DAYS = 365;
export const DEFAULT_NORMALIZED_DELEGATION_LOG: NormalizedDelegationLogConfig = { fullText: false, retentionDays: 30 };

/** Fold one layer's `delegation_log:` block; a bad value throws at load, like `computer_use:`. */
export function normalizeDelegationLogConfig(
  raw: YamlDelegationLogConfig | null | undefined,
  current: NormalizedDelegationLogConfig = DEFAULT_NORMALIZED_DELEGATION_LOG,
): NormalizedDelegationLogConfig {
  if (raw === null || raw === undefined) return current;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config.yaml: delegation_log must be a mapping');
  const { full_text: fullText = current.fullText, retention_days: retentionDays = current.retentionDays } = raw;
  if (typeof fullText !== 'boolean') throw new Error('config.yaml: delegation_log.full_text must be true or false');
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > MAX_DELEGATION_RETENTION_DAYS) {
    throw new Error(`config.yaml: delegation_log.retention_days must be a whole number from 1 to ${MAX_DELEGATION_RETENTION_DAYS}`);
  }
  return { fullText, retentionDays };
}

import chalk from 'chalk';

/** `inline` (PAN-7326) is the small path: the work agent writes and finalizes its own short plan. */
export type PlanningMode = 'interactive' | 'auto' | 'skip' | 'inline';

/** What `planning.default_mode` accepts. `inline` fits only very small issues, so it is chosen per issue (PAN-7326 D-4). */
const CONFIG_MODES: readonly PlanningMode[] = ['interactive', 'auto', 'skip'];
const PLANNING_MODES: readonly PlanningMode[] = [...CONFIG_MODES, 'inline'];

function isOneOf(modes: readonly PlanningMode[], value: string): value is PlanningMode {
  return (modes as readonly string[]).includes(value);
}

export interface ResolvePlanningModeInput {
  /** Explicit --plan <mode> value from the CLI. */
  planFlag?: string;
  /** Legacy --auto flag; treated as --plan skip with a deprecation warning. */
  legacyAuto?: boolean;
  /** Value from config.planning.default_mode (validated per D7 in this resolver). */
  configDefault?: string;
}

export interface ResolvePlanningModeResult {
  mode: PlanningMode;
  /** True when `--plan` or the legacy `--auto` chose the mode. */
  explicit: boolean;
  warnings: string[];
}

/**
 * Resolve the effective planning mode for `pan start`.
 *
 * Precedence (D3):
 *   1. Explicit --plan flag (validated).
 *   2. Legacy --auto flag → 'skip' plus deprecation warning.
 *   3. config.planning.default_mode (validated).
 *   4. Shipped default → 'auto'.
 *
 * Throws an Error naming the invalid source and the values that source accepts.
 */
export function resolvePlanningMode({
  planFlag,
  legacyAuto,
  configDefault,
}: ResolvePlanningModeInput): ResolvePlanningModeResult {
  const warnings: string[] = [];

  if (planFlag !== undefined) {
    if (!isOneOf(PLANNING_MODES, planFlag)) {
      throw new Error(
        `Invalid --plan value: ${planFlag}. Expected one of: ${PLANNING_MODES.join(', ')}.`,
      );
    }

    if (legacyAuto) {
      warnings.push(
        chalk.yellow(
          'Warning: --auto is deprecated. The --plan flag takes precedence; remove --auto.',
        ),
      );
    }

    return { mode: planFlag, explicit: true, warnings };
  }

  if (legacyAuto) {
    warnings.push(
      chalk.yellow('Warning: --auto is deprecated; use --plan skip instead.'),
    );
    return { mode: 'skip', explicit: true, warnings };
  }

  if (configDefault !== undefined) {
    if (!isOneOf(CONFIG_MODES, configDefault)) {
      throw new Error(
        `Invalid planning.default_mode config value: ${configDefault}. Expected one of: ${CONFIG_MODES.join(', ')}.`,
      );
    }
    return { mode: configDefault, explicit: false, warnings };
  }

  return { mode: 'auto', explicit: false, warnings };
}

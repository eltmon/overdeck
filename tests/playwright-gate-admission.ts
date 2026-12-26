/**
 * Machine-wide CPU and memory admission for local Playwright runs (PAN-7024).
 *
 * `src/dashboard/frontend/playwright.config.ts` loads this as its globalSetup
 * outside CI, so a local run waits in the same queue as Vitest, tsc lanes and
 * verification gates. Peak tree RSS (runner, workers, browsers and test
 * servers) is stored under `playwright:workers-<n>`, n being the workers the
 * run can keep busy. Unlike Vitest, any admission timeout refuses the run.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  admissionTimeoutKindOf,
  admittedAloneMessage,
  cpuBypassedMessage,
  describeWait,
  memoryRefusalMessage,
  memoryTimeoutOf,
  shouldBypassAdmission,
  timeoutRefusalMessage,
} from '../src/lib/cloister/gate-admission-run.js'
import {
  acquireQualityGateAdmission,
  type QualityGateAdmissionHandle,
} from '../src/lib/cloister/quality-gate-admission.js'
import { startPeakRssSampler } from '../src/lib/system-health/process-tree-rss.js'
import { startHoldLimit } from './playwright-hold-limit.js'

const MAX_WAIT_MS = 30 * 60_000

/** The slice of Playwright's FullConfig this setup reads. */
export interface PlaywrightConfigLike {
  workers: number
  fullyParallel?: boolean
}

export interface PlaywrightAdmissionDeps {
  env?: NodeJS.ProcessEnv
  argv?: readonly string[]
  cwd?: string
  acquire?: typeof acquireQualityGateAdmission
  startSampler?: typeof startPeakRssSampler
  warn?: (message: string) => void
}

/**
 * A person paces these sessions, so they neither queue nor hold a slot. Playwright's own
 * `debugMode()` treats `PWDEBUG=0` and `PWDEBUG=false` as explicitly disabled (not merely unset),
 * so this matches that instead of `Boolean(env.PWDEBUG)`, which reads either as enabled.
 */
export function isInteractiveRun(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return (Boolean(env.PWDEBUG) && env.PWDEBUG !== '0' && env.PWDEBUG !== 'false')
    || argv.includes('test-server')
    || argv.some((arg) => /^--(ui|ui-host|ui-port|debug)(=|$)/.test(arg))
}

/**
 * Workers the run can keep busy: one per spec file named on the command line. Playwright matches
 * filters as patterns, so any filter that is not an existing spec file may select many files and
 * counts as every worker, as does an option value passed as its own argument. `--repeat-each` is
 * read from argv because Playwright applies it to the config only after global setup.
 */
export function busyWorkers(config: PlaywrightConfigLike, argv: readonly string[], cwd: string): number {
  const repeats = argv.some((arg) => /^--repeat-each(=|$)/.test(arg))
  const filters = argv.slice(argv.indexOf('test') + 1).filter((arg) => !arg.startsWith('-'))
  const files = filters.map((arg) => resolve(cwd, arg.replace(/(:\d+){1,2}$/, '')))
  const allNamed = files.length > 0 && files.every((path) => path.endsWith('.spec.ts') && existsSync(path))
  if (!allNamed || repeats || config.fullyParallel) return config.workers
  return Math.min(config.workers, new Set(files).size)
}

export default async function playwrightGlobalSetup(
  config: PlaywrightConfigLike,
  deps: PlaywrightAdmissionDeps = {},
): Promise<(() => Promise<void>) | undefined> {
  const env = deps.env ?? process.env
  const argv = deps.argv ?? process.argv.slice(2)
  const cwd = deps.cwd ?? process.cwd()
  const warn = deps.warn ?? console.error
  if (shouldBypassAdmission(env) || isInteractiveRun(argv, env)) return undefined

  const footprintKey = `playwright:workers-${busyWorkers(config, argv, cwd)}`
  let admission: QualityGateAdmissionHandle
  try {
    admission = await (deps.acquire ?? acquireQualityGateAdmission)(
      { workspacePath: cwd, gateName: 'playwright', attempt: 1, footprintKey },
      {
        maxWaitMs: MAX_WAIT_MS,
        onWaiting: (reason) => warn(`[gate-admission] ${footprintKey} ${describeWait(reason)}`),
      },
    )
  } catch (error) {
    const memoryTimeout = memoryTimeoutOf(error)
    if (memoryTimeout) throw new Error(memoryRefusalMessage('playwright', MAX_WAIT_MS, memoryTimeout.reason))
    const timeoutKind = admissionTimeoutKindOf(error)
    if (timeoutKind !== undefined) throw new Error(timeoutRefusalMessage('playwright', MAX_WAIT_MS, timeoutKind))
    warn(`[gate-admission] proceeding without admission: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  if (admission.admittedAlone) warn(admittedAloneMessage(footprintKey, admission.footprintBytes))
  if (admission.cpuBypassed) warn(cpuBypassedMessage(footprintKey))
  env.OVERDECK_GATE_ADMITTED = '1'
  const sampler = (deps.startSampler ?? startPeakRssSampler)(process.pid)
  const holdLimit = startHoldLimit(() => admission.release(), { warn })

  return async () => {
    try {
      const limitReached = await holdLimit.finish()
      const peak = await sampler.stop()
      if (peak !== null && !limitReached) await admission.recordPeak(peak)
    } finally {
      await admission.release()
    }
  }
}

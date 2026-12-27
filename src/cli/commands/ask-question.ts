/**
 * PAN-7201: `pan ask --title …`, `pan ask list` and `pan ask resolve <id>`.
 *
 * These questions do not stop the agent. The dashboard stores the question and
 * shows it as a card; the operator's choice arrives as a normal message in the
 * conversation that asked. `pan ask <issue> "<question>"` (`ask.ts`) is the
 * other kind: a pipeline agent that cannot go on without the answer. `list` shows
 * both kinds (PAN-7594); the blocking ones come from the pipeline journals.
 */
import type { OperatorDecision } from '../../lib/cloister/operator-decision.js'
import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js'

/** Between a choice's label and what happens when it is picked. */
export const EFFECT_SEPARATOR = '::'

export interface QuestionOptions {
  title?: string
  option?: string[]
  context?: string
  recommend?: string
  careful?: boolean
  link?: string
  freeAnswer?: boolean
}

export interface QuestionDeps {
  call?: typeof callDashboard
  env?: NodeJS.ProcessEnv
  log?: (message: string) => void
  error?: (message: string) => void
  openDecisions?: (agentId?: string) => Promise<OperatorDecision[]>
}

/** Loaded on demand: `isolated-forward.ts` imports this file at every start of the CLI. */
async function readOpenDecisions(agentId?: string): Promise<OperatorDecision[]> {
  const { listOpenOperatorDecisions } = await import('../../lib/cloister/operator-decision.js')
  return listOpenOperatorDecisions(agentId)
}

/** True for the forms this file handles. Also read by `isolated-forward.ts`: they run with the agent's own token. */
export function isQuestionForm(argv: readonly string[]): boolean {
  if (argv[0] !== 'ask') return false
  const end = argv.indexOf('--')
  const flags = end === -1 ? argv : argv.slice(0, end)
  return argv[1] === 'list' || argv[1] === 'resolve' || flags.some((token) => token === '--title' || token.startsWith('--title='))
}

/** The request body, or the sentence that says what is wrong. The server checks lengths. */
export function questionBody(options: QuestionOptions): Record<string, unknown> | string {
  const choices = (options.option ?? []).map((value) => {
    const at = value.indexOf(EFFECT_SEPARATOR)
    return at === -1
      ? { label: value.trim(), effect: '' }
      : { label: value.slice(0, at).trim(), effect: value.slice(at + EFFECT_SEPARATOR.length).trim() }
  })
  if (choices.length < 2 || choices.length > 4) return 'Give 2 to 4 choices, each as --option "<label> :: <what happens>".'
  const vague = choices.find((choice) => !choice.label || !choice.effect)
  if (vague) return `Say what happens when "${vague.label}" is picked: --option "${vague.label || '<label>'} :: <what happens>".`
  if (!options.context?.trim()) return 'Give the background in one or two sentences with --context.'
  let recommended: number | null = null
  if (options.recommend !== undefined) {
    const position = /^\d+$/.test(options.recommend) ? Number(options.recommend) : NaN
    if (!(position >= 1 && position <= choices.length)) return `--recommend takes the number of a choice, 1 to ${choices.length}.`
    recommended = position - 1
  }
  return {
    title: options.title,
    context: options.context,
    choices,
    recommended,
    careful: options.careful === true,
    ...(options.link ? { link: options.link } : {}),
    allowFreeAnswer: options.freeAnswer !== false,
  }
}

interface ListedQuestion { id: string; askerId: string; title: string; status: string; answer: string | null }

/** Runs one of the three forms and returns the exit code. */
export async function runQuestionCommand(
  verb: 'ask' | 'list' | 'resolve',
  id: string | undefined,
  options: QuestionOptions = {},
  deps: QuestionDeps = {},
): Promise<number> {
  const call = deps.call ?? callDashboard
  const env = deps.env ?? process.env
  const log = deps.log ?? console.log
  const error = deps.error ?? console.error
  // Outside an isolated agent the CLI holds the machine's token, so it says who asks.
  const from = env.OVERDECK_AGENT_ID?.trim()
  const fail = (message: string): number => { error(message); return 1 }

  try {
    if (verb === 'list') {
      const response = await call('/api/questions', { method: 'GET' })
      if (!response.ok) return fail(await errorText(response))
      const { questions } = await response.json() as { questions: ListedQuestion[] }
      const own = questions.filter((q) => !from || q.askerId === from || `conv-${q.askerId}` === from)
      const blocking = await (deps.openDecisions ?? readOpenDecisions)(from)
      if (own.length === 0 && blocking.length === 0) log('No open questions.')
      for (const q of own) log(`${q.id}  ${q.status === 'open' ? 'open' : `answered: ${q.answer}`}  ${q.title}`)
      for (const d of blocking) {
        log(`${d.questionId}  open  ${d.question.replace(/\s+/g, ' ')}  (${d.issueId} waits for the answer; pan ask ${d.issueId} --withdraw takes it back)`)
      }
      return 0
    }
    if (verb === 'resolve') {
      if (!id) return fail('Say which question: pan ask resolve <id>.')
      const response = await call(`/api/questions/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: from ? { from } : {} })
      if (!response.ok) return fail(await errorText(response))
      log(`Closed ${id}.`)
      return 0
    }
    const body = questionBody(options)
    if (typeof body === 'string') return fail(body)
    const response = await call('/api/questions', { method: 'POST', body: from ? { ...body, from } : body })
    if (!response.ok) return fail(await errorText(response))
    const created = await response.json() as { id: string }
    log(`Asked the operator (${created.id}). Carry on; the answer arrives as a message. If it is answered another way: pan ask resolve ${created.id}`)
    return 0
  } catch (cause) {
    if (isDashboardUnreachable(cause)) return fail('The dashboard does not answer, so nothing was sent. Start it with pan up.')
    throw cause
  }
}

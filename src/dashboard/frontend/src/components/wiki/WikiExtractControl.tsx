// The wiki Extract button (PAN-6405, WI-4): sends "/okf extract" for the
// page shown, to the conversation beside the tab or (once
// extract-control-new-conversation lands) to a new conversation opened
// beside it. Renders nothing outside a project's configured OKF bundle.

import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { Conversation } from '../CommandDeck/ConversationList'
import { fetchRegisteredProjects } from '../CommandDeck/UnknownProjectState'
import { hasHeldMessage } from '../../lib/noteDelivery'
import { enqueueConversationSend } from '../../lib/composerSendQueue'
import { sendConversationMessage } from '../../lib/composerSend'
import { MenuItemButton, MenuOverlay, MenuSurface } from '../shared/ContextMenu'
import { useHomeSkillStates } from '../home/useHomeSkillStates'
import { extractMessage, projectKeyOfWikiRoot } from './extractMessage'
import type { WikiSource } from './wikiSource'
import { TOOL_BUTTON } from './WikiView'

export interface WikiExtractControlProps {
  source: WikiSource
  rootId: string
  wikiPath: string | undefined
  deckKey: string
  conversationBeside: Conversation | null
}

const NOT_EXTRACTABLE_TITLE = 'Open a page of the bundle to extract its topic.'
const SKILL_OFF_TITLE = 'The okf skill is off for this project. Turn it on in Skills.'

function samePath(a: string, b: string): boolean {
  return a.replace(/\/$/, '') === b.replace(/\/$/, '')
}

export function WikiExtractControl({ source, rootId, wikiPath, conversationBeside }: WikiExtractControlProps) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const projectKey = projectKeyOfWikiRoot(rootId)
  const indexQuery = useQuery({ queryKey: ['wiki-index', source.key], queryFn: () => source.index() })
  const states = useHomeSkillStates(projectKey ?? undefined, projectKey !== null)
  const projectsQuery = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects })

  if (projectKey === null) return null

  const index = indexQuery.data
  const shown = index ? wikiPath || index.home : undefined
  const page = index && shown !== undefined ? index.pages.find((p) => p.path === shown) : undefined
  const extractable = index !== undefined && page !== undefined && shown !== index.home && shown !== index.toc?.path
  const title = page?.title ?? ''

  const okfOff = states?.find((s) => s.name === 'okf')?.enabled === false
  const projectPath = projectsQuery.data?.find((p) => p.key === projectKey)?.path

  const sendTarget =
    conversationBeside &&
    extractable &&
    extractMessage(title, conversationBeside.harness) !== null &&
    projectPath !== undefined &&
    samePath(conversationBeside.cwd, projectPath)
      ? conversationBeside
      : null

  const disabledReason = okfOff ? SKILL_OFF_TITLE : indexQuery.isPending || !extractable ? NOT_EXTRACTABLE_TITLE : undefined

  function close() {
    setOpen(false)
  }

  function handleSendTo(target: Conversation) {
    const label = target.title ?? target.name
    if (hasHeldMessage(target.name)) {
      toast.error(`${label} already holds an unsent message. Send or clear it first.`)
      return
    }
    const message = extractMessage(title, target.harness)
    if (message === null) return
    setBusy(true)
    void enqueueConversationSend(target.name, () =>
      sendConversationMessage(target.name, message, undefined, undefined, undefined, { clientMessageId: crypto.randomUUID() }),
    )
      .then(() => toast(`Extract sent to ${label}`))
      .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }

  return (
    <span className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-testid="wiki-extract"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabledReason !== undefined}
        title={disabledReason}
        className={TOOL_BUTTON}
        onClick={() => setOpen((v) => !v)}
      >
        Extract
      </button>
      {open ? (
        <>
          <MenuOverlay onClick={close} />
          <MenuSurface aria-label="Extract" onClose={close} returnFocusRef={triggerRef} className="absolute right-0 top-full z-[1000] mt-1 w-[260px]">
            {sendTarget ? (
              <MenuItemButton
                data-testid="wiki-extract-send"
                disabled={busy}
                onClick={() => {
                  close()
                  handleSendTo(sendTarget)
                }}
              >
                {`Send to "${sendTarget.title ?? sendTarget.name}"`}
              </MenuItemButton>
            ) : null}
          </MenuSurface>
        </>
      ) : null}
    </span>
  )
}

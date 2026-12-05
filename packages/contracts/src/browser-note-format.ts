// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/annotations/browser-element-clipboard.ts @ 7ea5734d99f
// upstream: src/shared/browser/annotations/browser-annotation-output.ts @ 7ea5734d99f
//
// PAN-6040 (browser P4): the text Design Mode copies for a grabbed element and
// the markdown it builds from a tab's notes. Adaptations: Orca's grab payload
// carries `nearbyText` and `ancestorPath` beside `target`; Overdeck's
// `BrowserElementContext` holds them, so `BrowserGrabPayload` is
// `{ page, target: BrowserElementContext }`. The React line and the Source
// line fall back to the page-world `componentName` and `source` frame when
// the fiber walk found nothing. `formatBrowserAnnotationsAsMarkdown` becomes
// `formatBrowserNotesAsMarkdown` over `BrowserNote`: `includeDiagnostics` is
// `includePageDetails`, the tab id is the note's `tabId`, the note's priority,
// screenshot path, requested style changes (t3code wording,
// `property: old → new`) and region bounds are added, and Orca's
// document-preview (Windows path) page heading is dropped.
import type {
  BrowserElementContext,
  BrowserGrabComputedStyles,
  BrowserGrabPage,
  BrowserNote,
  BrowserNoteStyleChange,
  BrowserStackFrame,
} from "./browser-design"

/** One grabbed element with the page it was grabbed on. */
export interface BrowserGrabPayload {
  readonly page: BrowserGrabPage
  readonly target: BrowserElementContext
}

/** `file:line:col` of a page-world stack frame, or null without a file name. */
export function formatStackFrameLocation(frame: BrowserStackFrame | null): string | null {
  if (!frame?.fileName) return null
  const line = frame.lineNumber === null ? "" : `:${frame.lineNumber}`
  const column = frame.lineNumber === null || frame.columnNumber === null ? "" : `:${frame.columnNumber}`
  return `${frame.fileName}${line}${column}`
}

function reactComponentsOf(target: BrowserElementContext): string | null {
  return target.reactComponents || target.componentName || null
}

function sourceFileOf(target: BrowserElementContext): string | null {
  return target.sourceFile || formatStackFrameLocation(target.source)
}

// ── Grab text (Orca browser-element-clipboard.ts) ─────────────────────────

function compactInlineText(content: string, maxLength = 160): string {
  const normalized = content.replace(/\s+/g, " ").trim()
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 3)}...` : normalized
}

export function formatSingleGrabPayloadAsText(payload: BrowserGrabPayload): string {
  const lines: string[] = []
  const { target } = payload

  lines.push(`Attached browser context from ${payload.page.sanitizedUrl}`)
  lines.push("")

  lines.push("Selected element:")
  lines.push(target.tagName)
  if (target.accessibility.accessibleName) {
    lines.push(`Accessible name: "${target.accessibility.accessibleName}"`)
  }
  if (target.accessibility.role) {
    lines.push(`Role: ${target.accessibility.role}`)
  }
  lines.push(`Selector: ${target.selector}`)
  const sourceFile = sourceFileOf(target)
  if (sourceFile) {
    lines.push(`Source: ${sourceFile}`)
  }
  const reactComponents = reactComponentsOf(target)
  if (reactComponents) {
    lines.push(`React: ${reactComponents}`)
  }
  const { rectViewport } = target
  lines.push(`Dimensions: ${Math.round(rectViewport.width)}x${Math.round(rectViewport.height)}`)
  lines.push("")

  if (target.textSnippet) {
    lines.push("Text content:")
    lines.push(target.textSnippet)
    lines.push("")
  }

  if (target.nearbyText.length > 0) {
    lines.push("Nearby context:")
    for (const text of target.nearbyText) {
      lines.push(`- ${text}`)
    }
    lines.push("")
  }

  const styles = target.computedStyles
  const styleLines: string[] = []
  if (styles.display && styles.display !== "inline") {
    styleLines.push(`display: ${styles.display}`)
  }
  if (styles.position && styles.position !== "static") {
    styleLines.push(`position: ${styles.position}`)
  }
  if (styles.fontSize) {
    styleLines.push(`font-size: ${styles.fontSize}`)
  }
  if (styles.color) {
    styleLines.push(`color: ${styles.color}`)
  }
  if (styles.backgroundColor && styles.backgroundColor !== "rgba(0, 0, 0, 0)") {
    styleLines.push(`background: ${styles.backgroundColor}`)
  }
  if (styleLines.length > 0) {
    lines.push("Computed styles:")
    for (const sl of styleLines) {
      lines.push(`  ${sl}`)
    }
    lines.push("")
  }

  if (target.htmlSnippet) {
    lines.push("HTML:")
    lines.push(target.htmlSnippet)
    lines.push("")
  }

  if (target.ancestorPath.length > 0) {
    lines.push(`Ancestor path: ${target.ancestorPath.join(" > ")}`)
  }
  if (target.fullPath) {
    lines.push(`Full DOM path: ${target.fullPath}`)
  }

  return lines.join("\n").trimEnd()
}

function formatCuratedInlineStyles(payload: BrowserGrabPayload): string {
  const styles = payload.target.computedStyles
  const parts: string[] = []
  if (styles.display && styles.display !== "inline") {
    parts.push(`display: ${styles.display}`)
  }
  if (styles.position && styles.position !== "static") {
    parts.push(`position: ${styles.position}`)
  }
  if (styles.fontSize) {
    parts.push(`font-size: ${styles.fontSize}`)
  }
  if (styles.color) {
    parts.push(`color: ${styles.color}`)
  }
  if (styles.backgroundColor && styles.backgroundColor !== "rgba(0, 0, 0, 0)") {
    parts.push(`background: ${styles.backgroundColor}`)
  }
  return parts.join("; ")
}

/**
 * Formats one or more selected browser elements for clipboard copy/cut and pasting into agent chat.
 * Single-element selections keep the canonical format; multi-element selections use numbered peer entries.
 */
export function formatGrabPayloadsForClipboard(payloads: readonly BrowserGrabPayload[]): string {
  if (payloads.length === 0) {
    return ""
  }
  if (payloads.length === 1) {
    return formatSingleGrabPayloadAsText(payloads[0]!)
  }
  const firstUrl = payloads[0]!.page.sanitizedUrl
  const lines: string[] = [
    `Attached browser context (${payloads.length} elements) from ${firstUrl}`,
    "",
  ]
  payloads.forEach((payload, index) => {
    const { target } = payload
    const label = target.accessibility.accessibleName
      ? `<${target.tagName}> "${compactInlineText(target.accessibility.accessibleName, 60)}"`
      : target.textSnippet
        ? `<${target.tagName}> "${compactInlineText(target.textSnippet, 60)}"`
        : `<${target.tagName}>`
    lines.push(`[${index + 1}] ${label}`)
    if (payload.page.sanitizedUrl !== firstUrl) {
      lines.push(`- URL: ${payload.page.sanitizedUrl}`)
    }
    if (target.accessibility.role) {
      lines.push(`- Role: ${target.accessibility.role}`)
    }
    lines.push(`- Selector: ${target.selector}`)
    const sourceFile = sourceFileOf(target)
    if (sourceFile) {
      lines.push(`- Source: ${sourceFile}`)
    }
    const reactComponents = reactComponentsOf(target)
    if (reactComponents) {
      lines.push(`- React: ${reactComponents}`)
    }
    const { rectViewport } = target
    lines.push(`- Dimensions: ${Math.round(rectViewport.width)}x${Math.round(rectViewport.height)}`)
    if (target.textSnippet) {
      lines.push(`- Text: "${compactInlineText(target.textSnippet)}"`)
    }
    const inlineStyles = formatCuratedInlineStyles(payload)
    if (inlineStyles) {
      lines.push(`- Styles: ${inlineStyles}`)
    }
    if (target.htmlSnippet) {
      lines.push(`- HTML: ${compactInlineText(target.htmlSnippet, 400)}`)
    }
    if (target.ancestorPath.length > 0) {
      lines.push(`- Ancestor path: ${target.ancestorPath.join(" > ")}`)
    }
    lines.push("")
  })
  return lines.join("\n").trimEnd()
}

// ── Notes markdown (Orca browser-annotation-output.ts) ────────────────────

function formatPageHeading(page: BrowserGrabPage): string {
  try {
    const url = new URL(page.sanitizedUrl)
    return `${url.pathname}${url.search}`
  } catch {
    return page.sanitizedUrl || "current page"
  }
}

function annotationElementLabel(target: BrowserElementContext): string {
  const react = reactComponentsOf(target)
  const accessibleName = target.accessibility.accessibleName
  const base = accessibleName
    ? `${target.tagName} "${inlineText(accessibleName)}"`
    : target.textSnippet
      ? `${target.tagName} "${inlineText(target.textSnippet).slice(0, 60)}"`
      : target.tagName
  return react ? `${inlineText(react)} ${base}` : base
}

export const BROWSER_ANNOTATION_INLINE_TEXT_MAX_LENGTH = 2048

function inlineText(
  content: string,
  maxLength = BROWSER_ANNOTATION_INLINE_TEXT_MAX_LENGTH,
): string {
  // Bound scanning as well as retained text: page-controlled DOM snippets may be paste-sized.
  let normalized = ""
  let pendingSpace = false
  for (let index = 0; index < content.length && normalized.length < maxLength;) {
    const code = content.charCodeAt(index)
    if (isInlineWhitespaceCode(code)) {
      if (code === 13 && content.charCodeAt(index + 1) === 10) {
        index += 1
      }
      pendingSpace = normalized.length > 0
      index += 1
      continue
    }

    const codePoint = content.codePointAt(index)
    if (codePoint === undefined) {
      break
    }
    const char = String.fromCodePoint(codePoint)
    const extraSpaceLength = pendingSpace ? 1 : 0
    if (normalized.length + extraSpaceLength + char.length > maxLength) {
      break
    }
    if (pendingSpace) {
      normalized += " "
      pendingSpace = false
    }
    normalized += char
    index += char.length
  }
  return normalized
}

function isInlineWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

function formatStyles(styles: BrowserGrabComputedStyles): string[] {
  const lines: string[] = []
  const entries: [string, string][] = [
    ["display", styles.display],
    ["position", styles.position],
    ["width", styles.width],
    ["height", styles.height],
    ["margin", styles.margin],
    ["padding", styles.padding],
    ["color", styles.color],
    ["background", styles.backgroundColor],
    ["border", styles.border],
    ["border-radius", styles.borderRadius],
    ["font-family", styles.fontFamily],
    ["font-size", styles.fontSize],
    ["font-weight", styles.fontWeight],
    ["line-height", styles.lineHeight],
    ["text-align", styles.textAlign],
    ["z-index", styles.zIndex],
  ]
  for (const [name, value] of entries) {
    if (!value || value === "auto" || value === "normal") {
      continue
    }
    if (name === "position" && value === "static") {
      continue
    }
    if (name === "display" && value === "inline") {
      continue
    }
    if (name === "background" && value === "rgba(0, 0, 0, 0)") {
      continue
    }
    lines.push(`- ${name}: ${value}`)
  }
  return lines
}

// Scan fence lengths without a spread into Math.max; page-controlled HTML may contain arbitrarily many runs.
function maxBacktickRunLength(content: string, floor: number): number {
  let maxRun = floor
  let currentRun = 0

  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) !== 96) {
      currentRun = 0
      continue
    }

    currentRun += 1
    if (currentRun > maxRun) {
      maxRun = currentRun
    }
  }
  return maxRun
}

function fence(language: string, content: string): string[] {
  const maxRun = maxBacktickRunLength(content, 3)
  const marker = "`".repeat(maxRun + 1)
  return [`${marker}${language}`, content, marker]
}

function inlineCode(content: string): string {
  const maxRun = maxBacktickRunLength(content, 0)
  const marker = "`".repeat(maxRun + 1)
  const padding = content.startsWith("`") || content.endsWith("`") ? " " : ""
  return `${marker}${padding}${content}${padding}${marker}`
}

/** t3code `composerContextRecords.ts` wording: `property: old → new`, `(unset)` for an empty old value. */
export function formatStyleChange(change: BrowserNoteStyleChange): string {
  return `${change.property}: ${change.previousValue || "(unset)"} → ${change.value}`
}

function noteHeading(note: BrowserNote): string {
  if (note.elements.length === 1) return annotationElementLabel(note.elements[0]!.context)
  if (note.elements.length > 1) return `${note.elements.length} selected elements`
  if (note.kind === "markup") return "Markup"
  return note.regions.length === 1 ? "1 region" : `${note.regions.length} regions`
}

function formatBounds(rect: { x: number; y: number; width: number; height: number }): string {
  return `x=${Math.round(rect.x)}, y=${Math.round(rect.y)}, ${Math.round(rect.width)}x${Math.round(rect.height)}`
}

// Page details (tab id, layout, styles, DOM, HTML) are for layout debugging; agents locate and edit from the rest.
export function formatBrowserNotesAsMarkdown(
  notes: readonly BrowserNote[],
  { includePageDetails = false }: { includePageDetails?: boolean } = {},
): string {
  if (notes.length === 0) {
    return ""
  }

  const firstNote = notes[0]!
  const groups = new Map<string, { note: BrowserNote; index: number }[]>()
  notes.forEach((note, index) => {
    const url = note.page.sanitizedUrl
    const entries = groups.get(url) ?? []
    entries.push({ note, index })
    groups.set(url, entries)
  })
  const mixedPages = groups.size > 1
  const lines: string[] = mixedPages
    ? ["## Design Feedback across pages", ""]
    : [
        `## Design Feedback: ${formatPageHeading(firstNote.page)}`,
        "",
        `**URL:** ${firstNote.page.sanitizedUrl}`,
        ...(includePageDetails
          ? [
              `**Browser tab id:** ${firstNote.tabId}`,
              `**Viewport:** ${firstNote.page.viewportWidth}x${firstNote.page.viewportHeight}`,
            ]
          : []),
        "",
      ]

  for (const [url, entries] of groups) {
    if (mixedPages) {
      lines.push(`## Design Feedback: ${inlineText(formatPageHeading(entries[0]!.note.page))}`)
      lines.push("", `**URL:** ${inlineCode(inlineText(url))}`, "")
    }
    entries.forEach(({ note, index }) => {
      lines.push(`### ${index + 1}. ${noteHeading(note)}`)
      if (mixedPages && includePageDetails) {
        lines.push(`**Browser tab id:** ${inlineCode(inlineText(note.tabId))}`)
        lines.push(`**Viewport:** ${note.page.viewportWidth}x${note.page.viewportHeight}`)
      }
      lines.push(`**Intent:** ${note.intent}`)
      lines.push(`**Priority:** ${note.priority}`)

      if (note.elements.length === 1) {
        const target = note.elements[0]!.context
        lines.push(`**Selector:** ${inlineCode(target.selector)}`)
        const sourceFile = sourceFileOf(target)
        if (sourceFile) {
          lines.push(`**Source:** ${inlineText(sourceFile)}`)
        }
        if (target.selectedText) {
          lines.push(`**Selected text:** "${inlineText(target.selectedText)}"`)
        } else if (target.textSnippet) {
          lines.push(`**Text:** "${inlineText(target.textSnippet)}"`)
        }
        if (includePageDetails) {
          lines.push(...formatDiagnostics(target))
        }
      } else if (note.elements.length > 1) {
        lines.push("**Elements:**")
        note.elements.forEach(({ context: target }, itemIndex) => {
          const details: string[] = [`Selector: ${inlineCode(target.selector)}`]
          const sourceFile = sourceFileOf(target)
          if (sourceFile) {
            details.push(`Source: ${inlineText(sourceFile)}`)
          }
          if (target.selectedText) {
            details.push(`Selected text: "${inlineText(target.selectedText)}"`)
          } else if (target.textSnippet) {
            details.push(`Text: "${inlineText(target.textSnippet)}"`)
          }
          lines.push(
            `- **[${itemIndex + 1}]** ${annotationElementLabel(target)} — ${details.join(" | ")}`,
          )
          if (includePageDetails) {
            lines.push(...formatDiagnostics(target))
          }
        })
      }
      if (note.regions.length > 0) {
        lines.push("**Regions:**")
        for (const region of note.regions) {
          lines.push(`- ${formatBounds(region)}`)
        }
      }
      if (note.styleChanges.length > 0) {
        lines.push("**Style changes:**")
        for (const change of note.styleChanges) {
          const on = change.selector ? ` (${inlineCode(change.selector)})` : ""
          lines.push(`- ${formatStyleChange(change)}${on}`)
        }
      }
      lines.push(`**Feedback:** ${inlineText(note.comment)}`)
      if (note.screenshot) {
        lines.push(`**Screenshot:** ${inlineCode(note.screenshot.path)}`)
      }
      if (note.images.length > 0) {
        lines.push("**Images (open these files):**")
        for (const image of note.images) {
          lines.push(`- ${inlineCode(image.path)}`)
        }
      }
      lines.push("")
    })
  }

  return lines.join("\n").trimEnd()
}

function formatDiagnostics(target: BrowserElementContext): string[] {
  const rect = target.rectViewport
  const lines: string[] = []
  if (target.elementPath) {
    lines.push(`**Location:** ${inlineCode(target.elementPath)}`)
  }
  const reactComponents = reactComponentsOf(target)
  if (reactComponents) {
    lines.push(`**React:** ${inlineText(reactComponents)}`)
  }
  lines.push(`**Bounds:** ${formatBounds(rect)}`)
  if (target.cssClasses) {
    lines.push(`**Classes:** ${inlineCode(target.cssClasses)}`)
  }
  if (target.nearbyText.length > 0) {
    lines.push("**Nearby text:**")
    for (const text of target.nearbyText) {
      lines.push(`- ${inlineText(text)}`)
    }
  }
  if (target.nearbyElements?.length) {
    lines.push("**Nearby elements:**")
    for (const element of target.nearbyElements) {
      lines.push(`- ${inlineText(element)}`)
    }
  }
  const styleLines = formatStyles(target.computedStyles)
  if (styleLines.length > 0) {
    lines.push("**Computed styles:**")
    lines.push(...styleLines)
  }
  if (target.fullPath) {
    lines.push(`**Full DOM path:** ${inlineCode(target.fullPath)}`)
  }
  if (target.htmlSnippet) {
    lines.push("**HTML:**")
    lines.push(...fence("html", target.htmlSnippet))
  }
  return lines
}

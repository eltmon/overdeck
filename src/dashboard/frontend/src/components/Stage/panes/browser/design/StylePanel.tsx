/**
 * Design Mode's Style panel (PAN-6040, SPEC design.style, state 25, FR-6; after t3code's style
 * tweaks, T3-19). Every control is seeded from the first selected element's computed style
 * (`designState.styleSeed`); an edit sends `designStyle` and the overlay applies it live, with
 * `!important`, to every selected element. Changed fields are marked; the change list reads
 * `property: old → new` with Undo (`designStyle` with value null). With the aspect lock on, a width
 * or height edit also sets the other dimension in the seeded ratio.
 */
import type { BrowserDesignStyleProperty } from '@overdeck/contracts'
import { Link2, Link2Off } from 'lucide-react'
import { useState } from 'react'

import styles from './StylePanel.module.css'
import type { DesignMode } from './useDesignMode'

const FONT_FAMILIES = ['inherit', 'system-ui', 'sans-serif', 'serif', 'monospace']
const FONT_WEIGHTS = ['300', '400', '500', '600', '700', '800', '900']

type Field =
  | { readonly kind: 'text'; readonly property: BrowserDesignStyleProperty; readonly label: string }
  | { readonly kind: 'select'; readonly property: BrowserDesignStyleProperty; readonly label: string; readonly options: readonly string[] }
  | { readonly kind: 'color'; readonly property: BrowserDesignStyleProperty; readonly label: string }
  | { readonly kind: 'range'; readonly property: BrowserDesignStyleProperty; readonly label: string }

const GROUPS: ReadonlyArray<{ readonly title: string; readonly fields: readonly Field[] }> = [
  {
    title: 'Text',
    fields: [
      { kind: 'select', property: 'font-family', label: 'Font', options: FONT_FAMILIES },
      { kind: 'text', property: 'font-size', label: 'Size' },
      { kind: 'select', property: 'font-weight', label: 'Weight', options: FONT_WEIGHTS },
      { kind: 'text', property: 'line-height', label: 'Line height' },
    ],
  },
  {
    title: 'Colors',
    fields: [
      { kind: 'color', property: 'color', label: 'Text' },
      { kind: 'color', property: 'background-color', label: 'Background' },
      { kind: 'range', property: 'opacity', label: 'Opacity' },
    ],
  },
  {
    title: 'Border',
    fields: [
      { kind: 'text', property: 'border-radius', label: 'Radius' },
      { kind: 'color', property: 'border-color', label: 'Color' },
      { kind: 'text', property: 'border-width', label: 'Width' },
    ],
  },
  {
    title: 'Layout',
    fields: [
      { kind: 'text', property: 'width', label: 'Width' },
      { kind: 'text', property: 'height', label: 'Height' },
      { kind: 'text', property: 'padding', label: 'Padding' },
      { kind: 'text', property: 'margin', label: 'Margin' },
      { kind: 'text', property: 'gap', label: 'Gap' },
    ],
  },
]

const px = (value: string | undefined): number | null => {
  const parsed = Number.parseFloat(value ?? '')
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

/** `#rrggbb` for a color input, from a computed `rgb(…)` or hex value. */
function toHex(value: string): string {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value
  const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(value)
  if (!match) return '#000000'
  return `#${[match[1], match[2], match[3]].map((part) => Number(part).toString(16).padStart(2, '0')).join('')}`
}

export function StylePanel({ design }: { readonly design: DesignMode }) {
  const seed = design.state?.styleSeed ?? null
  const changes = design.state?.styleChanges ?? []
  const [drafts, setDrafts] = useState<Partial<Record<BrowserDesignStyleProperty, string>>>({})
  const [locked, setLocked] = useState(false)

  const changed = (property: BrowserDesignStyleProperty) => changes.some((change) => change.property === property)
  const valueOf = (property: BrowserDesignStyleProperty) =>
    drafts[property] ?? changes.find((change) => change.property === property)?.value ?? seed?.[property] ?? ''

  const apply = (property: BrowserDesignStyleProperty, value: string) => {
    setDrafts((current) => ({ ...current, [property]: value }))
    design.setStyle(property, value)
    if (!locked || (property !== 'width' && property !== 'height')) return
    // Aspect lock: keep the seeded width-to-height ratio.
    const seedWidth = px(seed?.width)
    const seedHeight = px(seed?.height)
    const next = px(value)
    if (seedWidth === null || seedHeight === null || next === null) return
    const other: BrowserDesignStyleProperty = property === 'width' ? 'height' : 'width'
    const scaled = property === 'width' ? (next * seedHeight) / seedWidth : (next * seedWidth) / seedHeight
    const otherValue = `${Math.round(scaled * 100) / 100}px`
    setDrafts((current) => ({ ...current, [other]: otherValue }))
    design.setStyle(other, otherValue)
  }

  const undo = (property: BrowserDesignStyleProperty) => {
    setDrafts((current) => {
      const rest = { ...current }
      delete rest[property]
      return rest
    })
    design.setStyle(property, null)
  }

  const control = (field: Field) => {
    const value = valueOf(field.property)
    const className = `${styles.field} ${changed(field.property) ? styles.changed : ''}`
    const label = `${field.label} (${field.property})`
    if (field.kind === 'select') {
      const options = field.options.includes(value) ? field.options : [value, ...field.options].filter(Boolean)
      return (
        <select aria-label={label} className={className} value={value} onChange={(event) => apply(field.property, event.target.value)}>
          {options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      )
    }
    if (field.kind === 'range') {
      return (
        <input
          aria-label={label}
          className={className}
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={value || '1'}
          onChange={(event) => apply(field.property, event.target.value)}
        />
      )
    }
    if (field.kind === 'color') {
      return (
        <span className={styles.colorPair}>
          <input aria-label={`${label} picker`} type="color" value={toHex(value)} onChange={(event) => apply(field.property, event.target.value)} />
          <input aria-label={label} className={className} value={value} onChange={(event) => apply(field.property, event.target.value)} />
        </span>
      )
    }
    return <input aria-label={label} className={className} value={value} spellCheck={false} onChange={(event) => apply(field.property, event.target.value)} />
  }

  return (
    <div className={styles.panel} role="group" aria-label="Style">
      {GROUPS.map((group) => (
        <div key={group.title} className={styles.group}>
          <span className={styles.eyebrow}>{group.title}</span>
          {group.fields.map((field) => (
            <label key={field.property} className={styles.row}>
              <span className={styles.label}>{field.label}</span>
              {control(field)}
            </label>
          ))}
          {group.title === 'Layout' ? (
            <button
              type="button"
              className={styles.lock}
              aria-pressed={locked}
              aria-label="Lock aspect ratio"
              title="Keep the width-to-height ratio"
              onClick={() => setLocked((value) => !value)}
            >
              {locked ? <Link2 size={13} aria-hidden="true" /> : <Link2Off size={13} aria-hidden="true" />}
            </button>
          ) : null}
        </div>
      ))}
      {changes.length > 0 ? (
        <ul className={styles.changes} aria-label="Style changes">
          {changes.map((change) => (
            <li key={change.property}>
              <span>
                {change.property}: {change.previousValue || '(unset)'} → {change.value}
              </span>
              <button type="button" className={styles.undo} onClick={() => undo(change.property)}>
                Undo
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

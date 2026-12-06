// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/browser/BrowserDeviceToolbar.tsx @ 797fc4471c1cffa7e78329e5451d072d374ff737
/**
 * The device toolbar (PAN-6039 WI-25, FR-8, T3-8, SPEC pane.device): the tab's viewport setting
 * — Fill, a device preset (grouped Phone, Tablet, Desktop) or Freeform — with width × height
 * fields (240–3840 px, area at most 3840 × 2160; an invalid size shows the limit and sends
 * nothing), an aspect lock, rotate, and drag handles on the frame (BrowserViewportResizeHandles).
 * Opening it on a Fill tab picks iPhone SE, as a browser's device mode does.
 *
 * Adapted from t3code's BrowserDeviceToolbar: its validation, aspect-locked typing and rotate
 * rules, on Overdeck's markup (a native select and plain fields) instead of t3code's UI kit.
 */
import {
  BROWSER_VIEWPORT_MAX_AREA,
  BROWSER_VIEWPORT_MAX_DIMENSION,
  BROWSER_VIEWPORT_MIN_DIMENSION,
  BROWSER_VIEWPORT_PRESETS,
  fixedViewportSize,
  type BrowserViewportPresetId,
  type BrowserViewportSetting,
} from '@overdeck/contracts'
import { Link2, RotateCw, Unlink2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserDeviceToolbar.module.css'
import paneStyles from './BrowserPane.module.css'

export const DEFAULT_DEVICE_SETTING: BrowserViewportSetting = { _tag: 'Preset', presetId: 'iphone-se', orientation: 'portrait' }
export const SIZE_LIMIT_MESSAGE = `Width and height must be ${BROWSER_VIEWPORT_MIN_DIMENSION}-${BROWSER_VIEWPORT_MAX_DIMENSION} px, at most 3840 × 2160 in all.`

const CATEGORIES = ['Phone', 'Tablet', 'Desktop'] as const

/** A typed size, or null when it is outside the limits. */
export function validViewportSize(width: number, height: number): { readonly width: number; readonly height: number } | null {
  const inRange = (side: number) => Number.isInteger(side) && side >= BROWSER_VIEWPORT_MIN_DIMENSION && side <= BROWSER_VIEWPORT_MAX_DIMENSION
  return inRange(width) && inRange(height) && width * height <= BROWSER_VIEWPORT_MAX_AREA ? { width, height } : null
}

export function BrowserDeviceToolbar() {
  const { snapshot, canOperate, actions } = useBrowserChromeContext()
  const setting = snapshot?.viewportSetting ?? { _tag: 'Fill' as const }
  const size = fixedViewportSize(setting) ?? snapshot?.viewport ?? { width: 1280, height: 800 }
  const [draft, setDraft] = useState<{ readonly width: string; readonly height: string } | null>(null)
  const [locked, setLocked] = useState(false)
  const [invalid, setInvalid] = useState(false)

  // Opening device mode on a Fill tab picks a device, once per opening.
  const opened = useRef(false)
  useEffect(() => {
    if (opened.current || !canOperate) return
    opened.current = true
    if (setting._tag === 'Fill') actions.setViewport(DEFAULT_DEVICE_SETTING)
  }, [canOperate, setting._tag, actions])

  const shown = draft ?? { width: String(size.width), height: String(size.height) }

  const commit = () => {
    if (draft === null) return
    const next = validViewportSize(Number(draft.width), Number(draft.height))
    if (next === null) {
      setInvalid(true)
      return
    }
    setInvalid(false)
    setDraft(null)
    if (next.width !== size.width || next.height !== size.height) actions.setViewport({ _tag: 'Freeform', ...next })
  }

  const type = (axis: 'width' | 'height', value: string) => {
    setInvalid(false)
    const numeric = Number(value)
    if (!locked || !Number.isFinite(numeric) || numeric <= 0) {
      setDraft({ ...shown, [axis]: value })
      return
    }
    // The aspect lock keeps the other side in proportion.
    const ratio = size.width / size.height
    setDraft(axis === 'width' ? { width: value, height: String(Math.round(numeric / ratio)) } : { width: String(Math.round(numeric * ratio)), height: value })
  }

  const rotate = () => {
    if (setting._tag === 'Preset') {
      actions.setViewport({ ...setting, orientation: setting.orientation === 'portrait' ? 'landscape' : 'portrait' })
    } else {
      const next = validViewportSize(size.height, size.width)
      if (next) actions.setViewport({ _tag: 'Freeform', ...next })
    }
  }

  const selected = setting._tag === 'Preset' ? setting.presetId : setting._tag === 'Fill' ? 'fill' : 'freeform'

  return (
    <div className={styles.toolbar} role="toolbar" aria-label="Device toolbar">
      <select
        className={styles.select}
        aria-label="Viewport"
        value={selected}
        disabled={!canOperate}
        onChange={(event) => {
          const value = event.target.value
          if (value === 'fill') actions.setViewport({ _tag: 'Fill' })
          else if (value === 'freeform') actions.setViewport({ _tag: 'Freeform', width: size.width, height: size.height })
          else actions.setViewport({ _tag: 'Preset', presetId: value as BrowserViewportPresetId, orientation: 'portrait' })
        }}
      >
        <option value="fill">Fill the pane</option>
        <option value="freeform">Freeform</option>
        {CATEGORIES.map((category) => (
          <optgroup key={category} label={category}>
            {BROWSER_VIEWPORT_PRESETS.filter((preset) => preset.category === category).map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label} · {preset.detail}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <input
        className={styles.size}
        aria-label="Width"
        inputMode="numeric"
        disabled={!canOperate || setting._tag === 'Fill'}
        value={shown.width}
        onChange={(event) => type('width', event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => event.key === 'Enter' && commit()}
      />
      <span className={styles.times} aria-hidden="true">
        ×
      </span>
      <input
        className={styles.size}
        aria-label="Height"
        inputMode="numeric"
        disabled={!canOperate || setting._tag === 'Fill'}
        value={shown.height}
        onChange={(event) => type('height', event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => event.key === 'Enter' && commit()}
      />
      <button
        type="button"
        className={paneStyles.iconButton}
        aria-label={locked ? 'Unlock aspect ratio' : 'Lock aspect ratio'}
        aria-pressed={locked}
        title={locked ? 'Unlock aspect ratio' : 'Lock aspect ratio'}
        disabled={!canOperate}
        onClick={() => setLocked((value) => !value)}
      >
        {locked ? <Link2 size={14} aria-hidden="true" /> : <Unlink2 size={14} aria-hidden="true" />}
      </button>
      <button
        type="button"
        className={paneStyles.iconButton}
        aria-label="Rotate"
        title="Rotate"
        disabled={!canOperate || setting._tag === 'Fill'}
        onClick={rotate}
      >
        <RotateCw size={14} aria-hidden="true" />
      </button>
      {invalid ? (
        <span className={styles.error} role="alert">
          {SIZE_LIMIT_MESSAGE}
        </span>
      ) : null}
      <span className={styles.spacer} />
      <button type="button" className={paneStyles.iconButton} aria-label="Close device toolbar" title="Close" onClick={() => actions.openPanel(null)}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  )
}

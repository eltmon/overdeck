// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/Annotation.css @ 0ac6e29b50
// upstream: apps/desktop/src/preview/PickPreload.ts @ 0ac6e29b50
//
// PAN-6040 (browser P4, WI-5): the overlay's CSS. t3code builds Annotation.css
// with Tailwind; Overdeck's overlay draws only outlines, labels and region
// boxes (the dashboard draws every control), so the sheet is these few rules
// as a plain string, themed by `--od-ring`, `--od-ring-foreground` and
// `--od-label-font` from the dashboard (FR-13). It is a constructed sheet in
// a closed shadow root, so page CSS and CSP `style-src` cannot reach it.

/** Marks every node the overlay owns, so hit-testing and region selection skip it. */
export const OVERLAY_ATTRIBUTE = 'data-overdeck-design';
/** Set on `<html>` to the current tool while Design Mode is on; drives the page cursor. */
export const TOOL_ATTRIBUTE = 'data-overdeck-design-tool';

/** Above every page z-index but one, as upstream. */
export const Z_INDEX_OVERLAY = 2147483646;

export const OVERLAY_CSS = `
:host { all: initial; }
.root { position: fixed; inset: 0; pointer-events: none; }
.box {
  position: fixed; left: 0; top: 0; display: none; box-sizing: border-box; pointer-events: none;
  border: 2px solid var(--od-ring, #2563eb); border-radius: 3px;
  background: color-mix(in srgb, var(--od-ring, #2563eb) 10%, transparent);
}
.box[data-kind="region"] { background: color-mix(in srgb, var(--od-ring, #2563eb) 6%, transparent); }
.box[data-kind="marquee"] { border-style: dashed; }
.label {
  position: fixed; left: 0; top: 0; display: none; max-width: 280px; overflow: hidden;
  white-space: nowrap; text-overflow: ellipsis; pointer-events: none; box-sizing: border-box;
  padding: 2px 6px; border-radius: 3px;
  background: var(--od-ring, #2563eb); color: var(--od-ring-foreground, #ffffff);
  font: 500 11px/16px var(--od-label-font, ui-monospace, monospace);
}
.hidden-hover [data-kind="hover"] { display: none !important; }
`;

/** Document-level rules: the crosshair over the page, and no backdrop behind the popover host. */
export const CURSOR_CSS = `
[${OVERLAY_ATTRIBUTE}]::backdrop { display: none !important; }
html[${TOOL_ATTRIBUTE}] body, html[${TOOL_ATTRIBUTE}] body * { cursor: crosshair !important; }
html[${TOOL_ATTRIBUTE}="draw"] body, html[${TOOL_ATTRIBUTE}="draw"] body * { cursor: auto !important; }
`;

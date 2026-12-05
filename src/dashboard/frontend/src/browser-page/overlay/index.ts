// PAN-6040 (browser P4): the Design Mode overlay, injected by the host into the
// tab's isolated world `overdeck-design` (PRD D-2, D-3). Bundled by
// scripts/build-browser-page-scripts.mjs into
// src/lib/browser/design/overlay.generated.ts. This is the build stub; the
// overlay itself arrives with WI-5.
;(globalThis as Record<string, unknown>).__overdeckDesignOverlay = { version: 0 }

export {}

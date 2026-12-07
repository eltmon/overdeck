// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/PickPreload.ts @ 1773b175cbc
//
// PAN-6050 (P14): the preload every native browser tab's guest runs, forced by
// webview-guard.ts whatever the `<webview>` element asked for. WI-5 ships it empty so
// the guard has a real preload path; WI-14 ports the shortcut and thumb-button parts.
export {};

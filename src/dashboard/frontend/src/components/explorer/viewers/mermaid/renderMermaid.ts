// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/components/files/MermaidViewer.tsx @ 2d8a843e6b
//
// The Mermaid safety rules shared by the .mmd viewer and the Markdown
// preview's mermaid fences (PAN-6400, NFR-6): a guard that refuses unsafe
// text, strict render options, and output shown only as an image.

// Mermaid lays out DOM before sanitizing its SVG. Refuse resource and config
// syntax before that pass so standalone files cannot initiate requests. Node
// metadata is YAML, whose escaped/aliased image keys cannot be checked lexically.
export const MERMAID_GUARD =
  /%%\s*\{|^\s*---|<\/?[A-Za-z]|<[!?]|@\s*\{|\b(?:img|image)\s*:|url\s*\(|@import|(?:https?|data|blob|file):/im;

/** True when the text must not be rendered (it trips the guard). */
export const isGuardedMermaid = (text: string): boolean => MERMAID_GUARD.test(text);

/**
 * Renders Mermaid text to an SVG string with the viewer's strict options.
 * Imports mermaid dynamically (a separate chunk). Rejects when Mermaid
 * rejects the text. Callers check isGuardedMermaid first.
 */
export async function renderMermaid(id: string, text: string, theme: 'light' | 'dark'): Promise<string> {
  const { default: mermaid } = await import('mermaid');
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: theme === 'dark' ? 'dark' : 'default',
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    maxTextSize: 50_000,
    suppressErrorRendering: true,
  });
  const { svg } = await mermaid.render(id, text);
  return svg;
}

/** The SVG as an <img> source. The SVG is never injected as HTML. */
export const mermaidDataUrl = (svg: string): string =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

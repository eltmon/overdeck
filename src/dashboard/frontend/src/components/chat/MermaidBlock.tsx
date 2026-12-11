/**
 * MermaidBlock (PAN-6400, WI-8): a fenced `mermaid` block in a located
 * Markdown preview, rendered as a diagram. It applies the .mmd viewer's
 * guard and strict render options, and shows the SVG only as an image
 * (never injected as HTML). Until the diagram is ready, or when rendering
 * fails or the guard refuses the text, the source shows as code.
 */
import { useEffect, useId, useState } from 'react';

import { useTheme } from '../../hooks/useTheme';
import { isGuardedMermaid, mermaidDataUrl, renderMermaid } from '../explorer/viewers/mermaid/renderMermaid';
import styles from '../CommandDeck/styles/command-deck.module.css';

type State = { status: 'loading' } | { status: 'ready'; svg: string } | { status: 'failed' };

export function MermaidBlock({ code }: { code: string }) {
  const resolvedTheme = useTheme((s) => s.resolvedTheme);
  const rawId = useId();
  const id = `mermaid-${rawId.replaceAll(':', '')}`;
  const guarded = isGuardedMermaid(code);
  const [state, setState] = useState<State>({ status: 'loading' });

  useEffect(() => {
    if (guarded) return;
    let cancelled = false;
    renderMermaid(id, code, resolvedTheme === 'dark' ? 'dark' : 'light').then(
      (svg) => {
        if (!cancelled) setState({ status: 'ready', svg });
      },
      () => {
        if (!cancelled) setState({ status: 'failed' });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [guarded, code, id, resolvedTheme]);

  if (!guarded && state.status === 'ready') {
    return <img data-testid="mermaid-block" src={mermaidDataUrl(state.svg)} alt="Diagram" className="max-w-full" />;
  }
  return (
    <pre className={styles.codePlain}>
      <code>{code}</code>
    </pre>
  );
}

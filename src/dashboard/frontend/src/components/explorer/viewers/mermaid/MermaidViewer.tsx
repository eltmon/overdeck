// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/components/files/MermaidViewer.tsx @ 2d8a843e6b
import { useEffect, useId, useState } from 'react';

import { useTheme } from '../../../../hooks/useTheme';
import { BinaryCard } from '../shared/BinaryCard';
import { ViewerAction, ViewerLoading, ViewerNotice } from '../shared/ViewerChrome';
import { isGuardedMermaid, mermaidDataUrl, renderMermaid } from './renderMermaid';

type State =
  | { status: 'loading' }
  | { status: 'ready'; svg: string }
  | { status: 'failed'; message: string };

export default function MermaidViewer(props: {
  readonly text: string;
  readonly name: string;
  readonly size: number;
  readonly downloadUrl: string;
}) {
  const resolvedTheme = useTheme((s) => s.resolvedTheme);
  const rawId = useId();
  const id = `mermaid-${rawId.replaceAll(':', '')}`;
  const [fit, setFit] = useState(true);
  const guarded = isGuardedMermaid(props.text);
  const [state, setState] = useState<State>({ status: 'loading' });
  // Import mermaid dynamically (a separate chunk), render off the main bundle, and ignore results after unmount.
  useEffect(() => {
    if (guarded) return;
    let cancelled = false;
    setState({ status: 'loading' });
    void (async () => {
      try {
        const svg = await renderMermaid(id, props.text, resolvedTheme === 'dark' ? 'dark' : 'light');
        if (!cancelled) setState({ status: 'ready', svg });
      } catch (cause) {
        if (!cancelled)
          setState({
            status: 'failed',
            message: cause instanceof Error ? cause.message : 'Could not render this diagram.',
          });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [guarded, props.text, id, resolvedTheme]);
  if (guarded)
    return (
      <>
        <ViewerNotice>
          This diagram contains resource URLs, markup, node metadata, or custom configuration, so
          it is not rendered.
        </ViewerNotice>
        <div className="min-h-0 flex-1" />
      </>
    );
  if (state.status === 'failed')
    return (
      <BinaryCard
        name={props.name}
        size={props.size}
        downloadUrl={props.downloadUrl}
        notice={state.message}
      />
    );
  if (state.status === 'loading') return <ViewerLoading />;
  const src = mermaidDataUrl(state.svg);
  return (
    <div className="min-h-0 flex-1 overflow-auto p-6">
      <div className="flex justify-end pb-2">
        <ViewerAction
          label={fit ? 'Show natural size' : 'Fit to width'}
          onClick={() => setFit((value) => !value)}
          pressed={fit}
        />
      </div>
      <img src={src} alt={props.name} className={fit ? 'max-w-full' : undefined} />
    </div>
  );
}

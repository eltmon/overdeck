/**
 * The `img` and `source` renderers of a located Markdown preview (PAN-5430).
 *
 * Every asset URL goes through resolveDocAsset: a path inside the previewed
 * root loads from the explorer download route (inline), http(s) stays as it
 * is, anything else is dropped. Images render inline (Tailwind preflight
 * makes img a block) so <div align="center"> centres them and badge rows stay
 * on one line. `media` passes through, so <picture> follows the browser's
 * color scheme, as on GitHub.
 */
import type React from 'react';
import type { ExtraProps } from 'react-markdown';

import { explorerDownloadUrl } from '../explorer/explorer-http';
import { resolveDocAsset, rewriteSrcSet } from '../../lib/markdownDocAssets';
import { cn } from '../../lib/utils';

/** Same shape as ChatMarkdownDocLocation; declared here so this module never imports ChatMarkdown (no import cycle). */
export interface DocAssetLocation {
  rootId: string;
  path: string;
}

/** The URL an asset in the located file should load from, or undefined to drop it. */
export function docAssetUrl(docLocation: DocAssetLocation, url: string | undefined): string | undefined {
  const target = resolveDocAsset(docLocation.path, url);
  if (target.kind === 'inside') return explorerDownloadUrl(docLocation.rootId, target.path, { inline: true });
  if (target.kind === 'external') return target.url;
  return undefined;
}

type WithDoc<T> = T & ExtraProps & { docLocation: DocAssetLocation };

export function MarkdownDocImage({ docLocation, node: _node, src, className, ...rest }: WithDoc<React.JSX.IntrinsicElements['img']>) {
  return <img {...rest} src={docAssetUrl(docLocation, typeof src === 'string' ? src : undefined)} className={cn('inline max-w-full', className)} />;
}

export function MarkdownDocSource({ docLocation, node: _node, srcSet, ...rest }: WithDoc<React.JSX.IntrinsicElements['source']>) {
  return <source {...rest} srcSet={rewriteSrcSet(srcSet, (url) => docAssetUrl(docLocation, url))} />;
}

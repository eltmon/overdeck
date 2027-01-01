/**
 * A located preview's heading (PAN-6566). With a SectionLinkProvider above
 * it, a heading that has an explicit section ID (`data-heading-id`, okf#14)
 * gets a "Copy link to section" button that copies the host's address for
 * it. Without a provider, or without an explicit ID, the heading renders
 * unchanged.
 *
 * PAN-8432: inside a message (`MarkdownHeadingBase`) a screen reader hears each
 * heading below the heading of the message. The tag, and so the look, stays.
 */
import { createContext, useContext, useState, type JSX } from 'react';
import type { ExtraProps } from 'react-markdown';
import { Link2 } from 'lucide-react';

import { cn } from '../../lib/utils';
import { MarkdownHeadingBase } from './headingLevels';

export interface SectionLinkHost {
  addressFor(sectionId: string): string;
}

const SectionLinkContext = createContext<SectionLinkHost | null>(null);
export const SectionLinkProvider = SectionLinkContext.Provider;

type Level = 1 | 2 | 3 | 4 | 5 | 6;
type HeadingProps = JSX.IntrinsicElements['h1'] & ExtraProps & { 'data-heading-id'?: string };

const COPY_BUTTON_CLASS =
  'ml-2 inline-flex align-middle text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100';

function CopySectionButton({ address, sectionId }: { address: string; sectionId: string }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  return (
    <>
      <button
        type="button"
        aria-label={`Copy link to section ${sectionId}`}
        title="Copy link to section"
        className={COPY_BUTTON_CLASS}
        onClick={() => {
          const clipboard = navigator.clipboard;
          if (!clipboard) {
            setStatus('failed');
            return;
          }
          clipboard.writeText(address).then(
            () => setStatus('copied'),
            () => setStatus('failed'),
          );
        }}
        onBlur={() => setStatus('idle')}
        onMouseLeave={() => setStatus('idle')}
      >
        <Link2 size={12} />
      </button>
      {status === 'copied' ? (
        <span role="status" className="ml-1 text-[11px]">
          Copied
        </span>
      ) : null}
      {status === 'failed' ? (
        <span role="status" className="ml-1 text-[11px]">
          Copy this address: <code className="select-all">{address}</code>
        </span>
      ) : null}
    </>
  );
}

/** A heading renderer for the given level (1-6); the returned component has a stable identity across renders. */
export function headingRenderer(level: Level) {
  const Tag = `h${level}` as const;
  return function Heading({ node: _node, children, ...props }: HeadingProps) {
    const host = useContext(SectionLinkContext);
    const base = useContext(MarkdownHeadingBase);
    const id = props['data-heading-id'];
    // `#` and `##` both open the sections of a message, so neither leaves a level out.
    const ariaLevel = base > 0 ? Math.min(6, base + Math.min(3, Math.max(1, level - 1))) : undefined;
    if (!host || !id) {
      return <Tag aria-level={ariaLevel} {...props}>{children}</Tag>;
    }
    return (
      <Tag aria-level={ariaLevel} {...props} className={cn(props.className, 'group')}>
        {children}
        <CopySectionButton address={host.addressFor(id)} sectionId={id} />
      </Tag>
    );
  };
}

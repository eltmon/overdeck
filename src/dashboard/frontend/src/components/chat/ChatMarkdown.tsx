/**
 * ChatMarkdown (PAN-451)
 *
 * Renders markdown content from assistant messages. Uses react-markdown with
 * remark-gfm for GitHub Flavored Markdown support and @pierre/diffs for Shiki
 * syntax highlighting with LRU cache.
 *
 * This is the full implementation — no stubs. Features:
 *   - GFM markdown (headers, lists, tables, strikethrough, etc.)
 *   - Shiki syntax highlighting with 500-entry LRU cache
 *   - Cache skipped during streaming to show progressive text
 *   - Copy button on code blocks (hover to reveal)
 *   - Error boundary falls back to plain text on highlight failure
 *   - Located previews (docLocation) render raw HTML through rehype-raw + rehype-sanitize (PAN-5430)
 *   - Chat text over 50,000 chars renders as plain text; variant="document" raises that to 500,000 (PAN-1866, PAN-6382)
 */

import React, {
  createContext,
  memo,
  useContext,
  useState,
  useCallback,
  useEffect,
  useMemo,
  type ReactNode,
} from 'react';
import { useQuery } from '@tanstack/react-query';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import type { StreamdownProps } from 'streamdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { remarkSoftBreaks } from './remarkSoftBreaks';
import { CheckIcon, CopyIcon } from 'lucide-react';
import type { Components, ExtraProps } from 'react-markdown';
import { resolveMarkdownFileLinkMeta, shouldPreserveMarkdownFileLinkHref, splitMarkdownTextFileLinks, type MarkdownFileLinkMeta } from '../../markdown-links';
import { classifyDocHref, docDirOf } from '../../lib/markdownDocLinks';
import { DOC_PREVIEW_SANITIZE_SCHEMA } from '../../lib/markdownDocSanitize';
import { MarkdownDocImage, MarkdownDocSource } from './MarkdownDocAssets';
import { headingRenderer } from './MarkdownDocHeading';
import { findHeadingBySlug, remarkHeadingSlugs } from '../../lib/remarkHeadingSlugs';
import { MarkdownFileLink } from './MarkdownFileLink';
import { MarkdownDocLink } from './MarkdownDocLink';
import { useFilePathExists } from '../../hooks/useFilePathExists';
import { isPicturePath } from '../../lib/openImagePath';
import { useTheme } from '../../hooks/useTheme';
import { useColorTheme } from '../../hooks/useColorTheme';
import { LRUCache } from '../../lib/lruCache';
import { fnv1a32 } from '../../lib/diffRendering';
import { isNativeShell } from '../../lib/nativeShell';
import { ensureSyntaxTheme, highlight, syntaxThemeName } from '../../lib/syntaxTheme';
import { TranscriptLink } from './TranscriptPullRequestLink';
import { useTranscriptConversation } from './transcriptConversation';
import { ConversationReferenceLink } from './ConversationReferenceLink';
import { remarkConversationReferences } from './remarkConversationReferences';
import { issueNumberPattern, MAY_NAME_ISSUE, remarkIssueReferences } from './remarkIssueReferences';
import { remarkSettingsPaths } from './remarkSettingsPaths';
import { IssueNumberLink } from './TranscriptIssueLink';
import { issueOfAddress } from '../../lib/openIssue';
import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import { SettingsPathLink } from '../settings-path/SettingsPathLink';
import { settingsPlaceFromHref } from '../settings-path/settingsLinkMode';
import { useConversationReferences } from './useConversationReferences';
import { EMPTY_CONVERSATION_REFS, parseConversationHref, type ConversationRef, type ConversationRefMap } from '../../lib/conversationReferences';
import styles from '../CommandDeck/styles/command-deck.module.css';

// ─── LRU Cache for syntax highlighting ───────────────────────────────────────

const MAX_HIGHLIGHT_CACHE_ENTRIES = 500;
const MAX_HIGHLIGHT_CACHE_MEMORY_BYTES = 50 * 1024 * 1024;
const highlightCache = new LRUCache<string>(
  MAX_HIGHLIGHT_CACHE_ENTRIES,
  MAX_HIGHLIGHT_CACHE_MEMORY_BYTES,
);

function estimateHighlightedSize(html: string, code: string): number {
  return Math.max(html.length * 2, code.length * 3);
}

function cacheKey(code: string, lang: string, themeName: string): string {
  return `${fnv1a32(code)}:${code.length}:${lang}:${themeName}`;
}

/** Sanitize Shiki HTML output before rendering with dangerouslySetInnerHTML.
 *  Only allows the tags and attributes that Shiki legitimately produces. */
const ALLOWED_SHIKI_TAGS = new Set(['span', 'pre', 'code', 'div', 'br']);
const ALLOWED_SHIKI_ATTRS = new Set(['class', 'style']);

const ALLOWED_CSS_PROPERTIES = new Set([
  'color', 'background-color', 'font-style', 'font-weight',
  'text-decoration', 'opacity',
]);

function sanitizeStyleAttr(styleValue: string): string {
  return styleValue.split(';')
    .map((d) => d.trim()).filter(Boolean)
    .filter((d) => {
      const [prop] = d.split(':');
      return prop && ALLOWED_CSS_PROPERTIES.has(prop.trim().toLowerCase());
    })
    .join('; ');
}

let sharedDomParser: DOMParser | null = null;

function getSharedDomParser(): DOMParser {
  if (!sharedDomParser) {
    sharedDomParser = new DOMParser();
  }
  return sharedDomParser;
}

function sanitizeShikiHtml(html: string): string {
  const doc = getSharedDomParser().parseFromString(html, 'text/html');

  function walk(node: Node): Node | null {
    if (node.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(node.textContent || '');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return null;
    }
    const el = node as Element;
    const tagName = el.tagName.toLowerCase();
    if (!ALLOWED_SHIKI_TAGS.has(tagName)) {
      return null;
    }
    const newEl = document.createElement(tagName);
    for (const attr of Array.from(el.attributes)) {
      if (!ALLOWED_SHIKI_ATTRS.has(attr.name.toLowerCase())) continue;
      if (attr.name === 'style') {
        const safe = sanitizeStyleAttr(attr.value);
        if (safe) newEl.setAttribute('style', safe);
      } else {
        newEl.setAttribute(attr.name, attr.value);
      }
    }
    for (const child of Array.from(el.childNodes)) {
      const sanitized = walk(child);
      if (sanitized) newEl.appendChild(sanitized);
    }
    return newEl;
  }

  const fragment = document.createDocumentFragment();
  for (const child of Array.from(doc.body.childNodes)) {
    const sanitized = walk(child);
    if (sanitized) fragment.appendChild(sanitized);
  }
  const wrapper = document.createElement('div');
  wrapper.appendChild(fragment);
  return wrapper.innerHTML;
}

// ─── Highlighter (lazy-loaded, active color theme's syntax colors — PAN-4644) ──

async function highlightCode(
  code: string,
  lang: string,
  isStreaming: boolean,
  themeName: string,
): Promise<string> {
  // PAN-6445: the cache holds sanitized HTML and is read even while streaming;
  // only writes are skipped while streaming, since a partial block's code
  // changes on every delta and would flood the LRU.
  const key = cacheKey(code, lang, themeName);
  const cached = highlightCache.get(key);
  if (cached !== null) return cached;

  try {
    const sanitized = sanitizeShikiHtml(await highlight(code, lang, themeName));
    if (!isStreaming) highlightCache.set(key, sanitized, estimateHighlightedSize(sanitized, code));
    return sanitized;
  } catch {
    // Unknown language — return escaped plaintext
    return `<pre><code>${code.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code></pre>`;
  }
}

// ─── Error boundary ───────────────────────────────────────────────────────────

interface ErrorBoundaryState { hasError: boolean }
class ChatMarkdownErrorBoundary extends React.Component<
  { children: ReactNode; fallback: ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: ReactNode; fallback: ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() { return { hasError: true }; }
  override render() {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

// ─── Code block with syntax highlighting ─────────────────────────────────────

interface CodeBlockProps {
  code: string;
  lang: string;
  isStreaming: boolean;
}

function CodeBlock({ code, lang, isStreaming }: CodeBlockProps) {
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const mode = useTheme((s) => s.resolvedTheme);
  const activeTheme = useColorTheme((s) => s.activeTheme(mode));
  const themeName = syntaxThemeName(activeTheme);

  useEffect(() => {
    // A local flag per effect run (not a shared ref) — a shared flag would
    // get reset to "not cancelled" by a newer run while an older run's
    // promise chain is still in flight, letting a stale highlight overwrite
    // a newer one once it resolves out of order (PAN-4644 review).
    let cancelled = false;
    void ensureSyntaxTheme(activeTheme).then(() => highlightCode(code, lang, isStreaming, themeName)).then((html) => {
      if (!cancelled) setHighlighted(html);
    }).catch(() => { /* registration or highlighting failed; keep the plain-text fallback */ });
    return () => { cancelled = true; };
  }, [code, lang, isStreaming, activeTheme, themeName]);

  const handleCopy = useCallback(() => {
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }, [code]);

  return (
    <div className={styles.codeBlock}>
      <button
        className={styles.copyButton}
        onClick={handleCopy}
        title="Copy code"
      >
        {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
      </button>
      {highlighted ? (
        <div
          className={styles.shikiOutput}
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{ __html: highlighted }}
        />
      ) : (
        <pre className={styles.codePlain}>
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}

// ─── Custom markdown components ───────────────────────────────────────────────

function transformMarkdownUrl(url: string): string {
  return shouldPreserveMarkdownFileLinkHref(url) ? url : defaultUrlTransform(url);
}

type ReactMarkdownRemarkPlugins = React.ComponentProps<typeof ReactMarkdown>['remarkPlugins'];
type ReactMarkdownRehypePlugins = React.ComponentProps<typeof ReactMarkdown>['rehypePlugins'];
type StreamdownComponents = NonNullable<StreamdownProps['components']>;

// PAN-5430: a located preview renders the file's raw HTML, sanitised. Chat
// markdown gets no rehype plugins, so its raw HTML stays literal text.
const DOC_PREVIEW_REHYPE_PLUGINS = [rehypeRaw, [rehypeSanitize, DOC_PREVIEW_SANITIZE_SCHEMA]] as ReactMarkdownRehypePlugins;

interface ChatMarkdownSettings {
  experimental?: {
    streamdownRenderer?: boolean;
  };
}

async function fetchChatMarkdownSettings(): Promise<ChatMarkdownSettings> {
  const res = await fetch('/api/settings');
  if (!res.ok) throw new Error('settings fetch failed');
  return res.json();
}

const StreamdownRendererContext = createContext(false);

export function ChatMarkdownSettingsProvider({ children }: { children: ReactNode }) {
  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: fetchChatMarkdownSettings,
    // The phone app (PAN-4837) cannot read settings; the defaults apply.
    enabled: !isNativeShell(),
    retry: false,
  });

  return (
    <StreamdownRendererContext.Provider value={settings?.experimental?.streamdownRenderer === true}>
      {children}
    </StreamdownRendererContext.Provider>
  );
}

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MarkdownNode[];
}

const TEXT_LINK_SKIP_NODE_TYPES = new Set(['code', 'inlineCode', 'link', 'linkReference', 'definition']);

const streamdownSanitizeSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    // Streamdown sanitizes before its urlTransform hook. Leave href protocol
    // filtering to rehype-harden + transformMarkdownUrl so file-link hrefs like
    // `package.json:1` survive while javascript:/data:/vbscript: remain blocked.
    href: undefined,
  },
};

const MermaidBlock = React.lazy(() => import('./MermaidBlock').then((m) => ({ default: m.MermaidBlock })));

const StreamdownRenderer = React.lazy(async () => {
  const [{ Streamdown, defaultRehypePlugins }] = await Promise.all([
    import('streamdown'),
    import('streamdown/styles.css'),
  ]);
  const streamdownRehypePlugins = [
    defaultRehypePlugins.raw,
    [(defaultRehypePlugins.sanitize as unknown[])[0], streamdownSanitizeSchema],
    defaultRehypePlugins.harden,
  ] as unknown as StreamdownProps['rehypePlugins'];
  const Renderer = (props: StreamdownProps) =>
    React.createElement(Streamdown, { ...props, rehypePlugins: streamdownRehypePlugins });
  return { default: Renderer };
});

/**
 * Gates MarkdownFileLink chip rendering on a server-side existence check
 * (PAN-1457). The regex heuristic in markdown-links.ts decides whether a
 * token looks path-shaped; this component asks the server whether the
 * candidate actually resolves to a file or directory under cwd. Phantom
 * paths like `conv/2209` render as plain text via the fallback prop;
 * confirmed files and directories render as the full chip.
 */
function MaybeFileLinkChip({
  meta,
  cwd,
  issueId,
  fallback,
}: {
  meta: MarkdownFileLinkMeta;
  cwd?: string;
  issueId?: string | null;
  fallback: ReactNode;
}) {
  const { state } = useFilePathExists(cwd, meta.filePath) as { state: string };
  if (state === 'exists') {
    return <MarkdownFileLink {...meta} issueId={issueId} />;
  }
  return <>{fallback}</>;
}

/**
 * PAN-7375: the href of a code span that is nothing but the absolute path of a picture; agents write most
 * paths as code. A command such as `/usr/bin/convert /tmp/a.png` is not one. A path that does not exist
 * still shows as code, because MaybeFileLinkChip falls back to the span.
 */
function picturePathHref(code: string | undefined): string | null {
  if (!code?.startsWith('/') || /\s\//.test(code) || !isPicturePath(code)) return null;
  // In an href these would end the path or start an escape.
  return code.replace(/[%?#]/g, encodeURIComponent);
}

function remarkBareFileTextLinks(options: { cwd?: string } = {}) {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (!node.children || TEXT_LINK_SKIP_NODE_TYPES.has(node.type)) return;

      const children: MarkdownNode[] = [];
      for (const child of node.children) {
        const pictureHref = child.type === 'inlineCode' ? picturePathHref(child.value) : null;
        if (child.type === 'text' && child.value !== undefined) {
          for (const segment of splitMarkdownTextFileLinks(child.value, options.cwd)) {
            children.push(segment.href
              ? {
                type: 'link',
                url: segment.href,
                title: null,
                children: [{ type: 'text', value: segment.text }],
              }
              : { type: 'text', value: segment.text });
          }
        } else if (pictureHref) {
          children.push({ type: 'link', url: pictureHref, title: null, children: [child] });
        } else {
          visit(child);
          children.push(child);
        }
      }
      node.children = children;
    };

    visit(tree);
  };
}

/** The file this markdown is, when known: document-relative links resolve against it (PAN-5337). */
export interface ChatMarkdownDocLocation {
  rootId: string;
  path: string;
}

// PAN-5337: scrolls a `#slug` fragment link to its heading inside the
// nearest preview, instead of letting the browser navigate and rewrite
// location.hash (D7). A fragment with no matching heading does nothing.
function scrollToHeading(slug: string) {
  return (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    const container = event.currentTarget.closest('[data-testid="markdown-tab"]');
    if (!container) return;
    findHeadingBySlug(container, slug)?.scrollIntoView({ block: 'start' });
  };
}

// Created once at module scope (PAN-6566) so component identity is stable across renders.
const DOC_HEADINGS = {
  h1: headingRenderer(1),
  h2: headingRenderer(2),
  h3: headingRenderer(3),
  h4: headingRenderer(4),
  h5: headingRenderer(5),
  h6: headingRenderer(6),
};

function makeComponents(
  isStreaming: boolean,
  cwd: string | undefined,
  issueId: string | null | undefined,
  conversationRefs: ConversationRefMap,
  docLocation: ChatMarkdownDocLocation | undefined,
  ownerConversation: string | undefined,
): Components & StreamdownComponents {
  const conversationRefsByRouteKey = new Map<string, ConversationRef>();
  for (const ref of conversationRefs.values()) conversationRefsByRouteKey.set(ref.routeKey, ref);
  return {
    pre({ children }: React.JSX.IntrinsicElements['pre'] & ExtraProps) {
      // Extract code block contents
      const child = React.Children.toArray(children)[0];
      if (!React.isValidElement(child)) {
        return <pre>{children}</pre>;
      }
      const codeEl = child as React.ReactElement<{
        className?: string;
        children?: ReactNode;
      }>;
      const className = codeEl.props.className ?? '';
      const lang = /language-(\w+)/.exec(className)?.[1] ?? '';
      const code = String(codeEl.props.children ?? '').trimEnd();
      // PAN-6400: a located preview renders a mermaid fence as a diagram.
      if (docLocation && lang === 'mermaid' && !isStreaming) {
        return (
          <ChatMarkdownErrorBoundary fallback={<pre className={styles.codePlain}><code>{code}</code></pre>}>
            <React.Suspense fallback={<pre className={styles.codePlain}><code>{code}</code></pre>}>
              <MermaidBlock key={code} code={code} />
            </React.Suspense>
          </ChatMarkdownErrorBoundary>
        );
      }

      return (
        <ChatMarkdownErrorBoundary
          fallback={
            <pre className={styles.codePlain}>
              <code>{code}</code>
            </pre>
          }
        >
          <CodeBlock code={code} lang={lang} isStreaming={isStreaming} />
        </ChatMarkdownErrorBoundary>
      );
    },
    a({ href, children }: React.JSX.IntrinsicElements['a'] & ExtraProps) {
      // PAN-5339 FR-7: a hand-written /conv/<key> link gets the same in-dashboard
      // click and tooltip as a generated one, when its key resolves. A link
      // remarkConversationReferences generated always points at
      // /conv/<routeKey> (the numeric id) even when the original reference
      // was name-form, so the routeKey index catches those too.
      const conversationKey = parseConversationHref(href);
      const conversationRef = conversationKey
        ? conversationRefs.get(conversationKey) ?? conversationRefsByRouteKey.get(conversationKey)
        : undefined;
      // D9: unlike a generated reference, a hand-written link to the current
      // conversation still renders in-app — the agent chose to link it.
      if (conversationRef) {
        return <ConversationReferenceLink conversationRef={conversationRef} className={styles.mdLink}>{children}</ConversationReferenceLink>;
      }

      // PAN-7826: a path remarkSettingsPaths found, or a link the agent wrote itself.
      const settings = settingsPlaceFromHref(href);
      if (settings) return <SettingsPathLink place={settings.id} className={styles.mdLink}>{children}</SettingsPathLink>;

      // PAN-8027: a number remarkIssueReferences found, or a link the agent wrote itself.
      const issue = href?.startsWith('/issues/') && !docLocation ? issueOfAddress(href) : null;
      if (href && issue) return <IssueNumberLink href={href} {...issue} className={styles.mdLink}>{children}</IssueNumberLink>;

      const classified = classifyDocHref(href);

      if (docLocation) {
        if (classified.kind === 'relative') {
          return (
            <MarkdownDocLink rootId={docLocation.rootId} fromDir={docDirOf(docLocation.path)} target={classified}>
              {children}
            </MarkdownDocLink>
          );
        }
        if (classified.kind === 'fragment') {
          return (
            <a href={`#${classified.slug}`} className={styles.mdLink} onClick={scrollToHeading(classified.slug)}>
              {children}
            </a>
          );
        }
      }

      const fileLinkMeta = resolveMarkdownFileLinkMeta(href, cwd);
      if (fileLinkMeta) {
        return (
          <MaybeFileLinkChip
            meta={fileLinkMeta}
            cwd={cwd}
            issueId={issueId}
            fallback={children}
          />
        );
      }

      // PAN-5337: a relative href nothing above resolved must never reach the
      // browser — it would resolve against the current /conv/<id> URL and 404.
      if (classified.kind === 'relative') {
        return <span data-testid="markdown-inert-link">{children}</span>;
      }

      // Block javascript: and data: URIs to prevent XSS from assistant markdown
      const safeHref =
        typeof href === 'string' &&
        href.trim().length > 0 &&
        !/^(javascript|data|vbscript):/i.test(href.trim())
          ? href
          : undefined;
      // PAN-3822 / PAN-4714: inside a conversation, PR/MR URLs get a link/unlink menu and issue URLs open the issue drawer.
      return <TranscriptLink href={safeHref} className={styles.mdLink} ownerConversation={ownerConversation}>{children}</TranscriptLink>;
    },
    ...(docLocation
      ? {
          img: (props: React.JSX.IntrinsicElements['img'] & ExtraProps) => <MarkdownDocImage {...props} docLocation={docLocation} />,
          source: (props: React.JSX.IntrinsicElements['source'] & ExtraProps) => <MarkdownDocSource {...props} docLocation={docLocation} />,
          ...DOC_HEADINGS,
        }
      : {}),
  };
}

// ─── Main component ───────────────────────────────────────────────────────────

interface ChatMarkdownProps {
  text: string;
  isStreaming?: boolean;
  cwd?: string;
  issueId?: string | null;
  useStreamdown?: boolean;
  /** The file this markdown is (PAN-5337): document-relative links resolve against it. */
  docLocation?: ChatMarkdownDocLocation;
  /** Conversation owner for links when no ConversationPullRequestProvider is mounted. */
  ownerConversation?: string;
  /**
   * 'document' (PAN-6382): a file or artifact the operator opened on purpose.
   * It renders markdown up to LARGE_DOCUMENT_CHARS instead of the chat guard's
   * LARGE_MESSAGE_CHARS. Default 'chat'.
   */
  variant?: 'chat' | 'document';
  /** PAN-7143: render each single newline as a line break (user message bubbles). */
  softBreaks?: boolean;
}

interface ChatMarkdownBodyProps extends ChatMarkdownProps {
  conversationRefs: ConversationRefMap;
  /** The numbers to link, from `issueNumberPattern`; none without it. */
  issuePattern?: string;
}

// Messages above this size are rendered as plain text behind a collapse instead
// of through the markdown parser + syntax highlighter, which freezes the panel on
// very large content (e.g. a backlog-sequencer manifest accidentally inlined into a
// single message — PAN-1866). Skipping markdown means the browser never builds a
// huge AST or runs Shiki over hundreds of KB.
const LARGE_MESSAGE_CHARS = 50_000;
// PAN-6382: documents (PRDs, previewed files) the operator opened on purpose
// render as markdown far past the chat guard. 500,000 covers every PRD in
// .pan/drafts/ (max ~418 KB) and still stops a pathological file.
const LARGE_DOCUMENT_CHARS = 500_000;
const LARGE_MESSAGE_PREVIEW_CHARS = 8_000;

function largeTextLimit(variant: ChatMarkdownProps['variant']): number {
  return variant === 'document' ? LARGE_DOCUMENT_CHARS : LARGE_MESSAGE_CHARS;
}

function LargeMessageBlock({ text, noun }: { text: string; noun: 'message' | 'document' }) {
  const [expanded, setExpanded] = useState(false);
  const kb = Math.round(text.length / 1024);
  const overPreview = text.length > LARGE_MESSAGE_PREVIEW_CHARS;
  const shown = expanded || !overPreview ? text : text.slice(0, LARGE_MESSAGE_PREVIEW_CHARS);
  return (
    <div className={styles.chatMarkdown}>
      <div style={{ fontSize: '0.8em', opacity: 0.6, marginBottom: 6 }}>
        Large {noun} ({kb} KB) — rendered as plain text to keep the panel responsive.
      </div>
      <pre className={styles.mdFallback} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
        {shown}{!expanded && overPreview ? '\n…' : ''}
      </pre>
      {overPreview && (
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          style={{ marginTop: 6, fontSize: '0.8em', background: 'none', border: 'none', color: 'var(--color-accent)', cursor: 'pointer', padding: 0 }}
        >
          {expanded ? 'Show less' : `Show full ${noun} (${kb} KB)`}
        </button>
      )}
    </div>
  );
}

const ChatMarkdownBody = memo(function ChatMarkdownBody({
  text,
  isStreaming = false,
  cwd,
  issueId,
  useStreamdown,
  conversationRefs,
  issuePattern = '',
  docLocation,
  ownerConversation,
  variant = 'chat',
  softBreaks = false,
}: ChatMarkdownBodyProps) {
  // PAN-6445: primitive deps keep `components` (and every custom renderer) stable
  // when a caller passes a fresh docLocation object with the same fields.
  const docRootId = docLocation?.rootId;
  const docPath = docLocation?.path;
  const components = useMemo(
    () => makeComponents(isStreaming, cwd, issueId, conversationRefs, docRootId !== undefined && docPath !== undefined ? { rootId: docRootId, path: docPath } : undefined, ownerConversation),
    [isStreaming, cwd, issueId, conversationRefs, docRootId, docPath, ownerConversation],
  );
  // Streamdown's internal processor cache keys a plugin's options via
  // JSON.stringify, and JSON.stringify(Map) always serializes to "{}" — so
  // without a plain string field here, every render's conversationRefs
  // (empty or resolved, this message's or another's) collides on the same
  // cache key, and Streamdown keeps reusing whichever processor (and its
  // closed-over refs) happened to be built first (PAN-5339).
  const conversationRefsCacheBust = useMemo(
    () => Array.from(conversationRefs, ([key, ref]) => `${key}:${ref.routeKey}:${ref.isCurrent}`).sort().join('|'),
    [conversationRefs],
  );
  const remarkPlugins = useMemo(
    () => [
      remarkGfm,
      // PAN-7826: directly after GFM, so the plugins below skip its links. A previewed file may document another product.
      ...(docLocation ? [remarkHeadingSlugs] : [remarkSettingsPaths]),
      [remarkConversationReferences, { refs: conversationRefs, _cacheBust: conversationRefsCacheBust }],
      ...(issuePattern ? [[remarkIssueReferences, { pattern: issuePattern }]] : []),
      [remarkBareFileTextLinks, { cwd }],
      ...(softBreaks ? [remarkSoftBreaks] : []),
    ] as ReactMarkdownRemarkPlugins,
    [cwd, conversationRefs, conversationRefsCacheBust, issuePattern, docLocation, softBreaks],
  );
  const rehypePlugins = docLocation ? DOC_PREVIEW_REHYPE_PLUGINS : undefined;
  const contextUseStreamdown = useContext(StreamdownRendererContext);
  const renderWithStreamdown = useStreamdown ?? contextUseStreamdown;

  // Guard: pathologically large text would freeze the markdown parser/
  // highlighter — render it as plain text behind a collapse instead (PAN-1866).
  // variant="document" raises the limit from LARGE_MESSAGE_CHARS to
  // LARGE_DOCUMENT_CHARS via largeTextLimit (PAN-6382).
  if (text.length > largeTextLimit(variant)) {
    return (
      <ChatMarkdownErrorBoundary fallback={<pre className={styles.mdFallback}>{text}</pre>}>
        <LargeMessageBlock text={text} noun={variant === 'document' ? 'document' : 'message'} />
      </ChatMarkdownErrorBoundary>
    );
  }

  return (
    <ChatMarkdownErrorBoundary fallback={<pre className={styles.mdFallback}>{text}</pre>}>
      <div className={styles.chatMarkdown}>
        {renderWithStreamdown ? (
          <React.Suspense
            fallback={
              <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components} urlTransform={transformMarkdownUrl}>
                {text}
              </ReactMarkdown>
            }
          >
            <StreamdownRenderer
              // PAN-5339: Streamdown's own memo() comparator on this component
              // ignores `components`/`remarkPlugins`/`rehypePlugins` entirely —
              // it only compares `children` (the text) and a handful of other
              // props — so when conversationRefs resolves without the text
              // changing, React treats props as equal and never re-renders it.
              // Keying on the refs signature forces a fresh mount instead. The
              // issue pattern also arrives after the text (PAN-8027).
              key={`${conversationRefsCacheBust} ${issuePattern}`}
              mode={isStreaming ? 'streaming' : 'static'}
              remarkPlugins={remarkPlugins as StreamdownProps['remarkPlugins']}
              components={components as StreamdownProps['components']}
              urlTransform={(url) => transformMarkdownUrl(url)}
            >
              {text}
            </StreamdownRenderer>
          </React.Suspense>
        ) : (
          <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components} urlTransform={transformMarkdownUrl}>
            {text}
          </ReactMarkdown>
        )}
      </div>
    </ChatMarkdownErrorBoundary>
  );
});

/**
 * PAN-5339 D4: inside a transcript, resolves `text`'s conversation-reference
 * keys and passes the map down. Text over its variant's limit (largeTextLimit)
 * skips resolution entirely — it already renders as plain text (see the guard
 * in `ChatMarkdownBody`), so there's nothing to link.
 */
function ChatMarkdownWithConversationRefs({ text, currentConversationName, ...rest }: ChatMarkdownProps & { currentConversationName: string }) {
  const linkable = text.length > largeTextLimit(rest.variant) ? '' : text;
  const conversationRefs = useConversationReferences(linkable, currentConversationName);
  // PAN-8027: a previewed file may be about another product.
  const mayNameIssue = !rest.docLocation && MAY_NAME_ISSUE.test(linkable);
  const { data: projects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000, enabled: mayNameIssue });
  const issuePattern = mayNameIssue && Array.isArray(projects) ? issueNumberPattern(projects) : '';
  return <ChatMarkdownBody text={text} conversationRefs={conversationRefs} issuePattern={issuePattern} {...rest} />;
}

export const ChatMarkdown = memo(function ChatMarkdown(props: ChatMarkdownProps) {
  const transcript = useTranscriptConversation();
  return transcript
    ? <ChatMarkdownWithConversationRefs {...props} currentConversationName={transcript.conversationName} />
    : <ChatMarkdownBody {...props} conversationRefs={EMPTY_CONVERSATION_REFS} />;
});

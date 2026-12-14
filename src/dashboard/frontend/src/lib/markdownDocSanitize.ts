/**
 * The sanitize schema for a located Markdown preview (PAN-5430).
 *
 * A document preview renders the file's raw HTML (a centred README logo,
 * <details>, <kbd>) through rehype-raw, then this schema. It is GitHub's
 * defaultSchema plus three changes: headings keep the data-heading-slug and
 * data-heading-id that remarkHeadingSlugs stamps (PAN-5337 #heading
 * scrolling, PAN-6566 okf#14 explicit section ids); href protocols are
 * not filtered here, because `src/a.ts:12` would read as a protocol and lose
 * its href — javascript:/data:/vbscript: hrefs are still blocked by
 * react-markdown's urlTransform and the `a` component; and elements whose
 * content is raw text or foreign markup are stripped with their content, so
 * none of it shows as text. Chat markdown never uses this schema.
 */
import { defaultSchema, type Options as SanitizeSchema } from 'rehype-sanitize';

const HEADING_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const;

const STRIPPED_WITH_CONTENT = [
  'style', 'iframe', 'noscript', 'noembed', 'noframes', 'template', 'textarea', 'title', 'xmp', 'svg', 'math',
];

export const DOC_PREVIEW_SANITIZE_SCHEMA: SanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    ...Object.fromEntries(
      HEADING_TAGS.map((tag) => [tag, [...(defaultSchema.attributes?.[tag] ?? []), 'dataHeadingSlug', 'dataHeadingId']]),
    ),
  },
  protocols: { ...defaultSchema.protocols, href: undefined },
  strip: [...(defaultSchema.strip ?? []), ...STRIPPED_WITH_CONTENT],
};

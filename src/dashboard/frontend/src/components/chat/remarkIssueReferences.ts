/**
 * remarkIssueReferences (PAN-8027): an issue number of a registered project becomes a link to `/issues/<ID>`, which
 * `IssueNumberLink` opens in the drawer. Like `remarkConversationReferences` it skips code blocks and links, and
 * links an inline code value only when the number is all of it.
 */
import { issuePrefixesOf, type RegisteredProjectLite } from '../CommandDeck/projectsData';

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MarkdownNode[];
}

const SKIP_NODE_TYPES = new Set(['code', 'link', 'linkReference', 'definition']);

/** Whether a text can name an issue at all; without one the project list is not read. */
export const MAY_NAME_ISSUE = /[A-Z]-?\d/;

/**
 * The pattern of the issue numbers of these projects, or '' without a prefix. Upper case only, and not as a part of an
 * address, a path, a file name or a version. Rally writes its numbers without a dash (`US123`).
 *
 * A string and no `Set` or `RegExp`: Streamdown keys its processor cache by the JSON of the plugin options, where both
 * of those become `{}`.
 */
export function issueNumberPattern(projects: readonly (RegisteredProjectLite & { tracker?: string | null })[]): string {
  const alternatives = projects.flatMap((project) => issuePrefixesOf(project)
    .filter((prefix) => /^[A-Z][A-Z0-9_]*$/.test(prefix))
    .map((prefix) => (project.tracker === 'rally' ? `${prefix}-?` : `${prefix}-`)));
  if (alternatives.length === 0) return '';
  return `(?<![\\w/.-])(?:${[...new Set(alternatives)].sort().join('|')})\\d{1,7}(?![\\w-]|\\.\\w|/\\S*\\.\\w)`;
}

const linkTo = (issueId: string, child: MarkdownNode): MarkdownNode => ({ type: 'link', url: `/issues/${issueId}`, title: null, children: [child] });

export function remarkIssueReferences({ pattern }: { pattern: string }) {
  return (tree: MarkdownNode) => {
    if (!pattern) return;
    const inText = new RegExp(`(${pattern})`);
    const whole = new RegExp(`^${pattern}$`);

    const visit = (node: MarkdownNode) => {
      if (!node.children || SKIP_NODE_TYPES.has(node.type)) return;
      node.children = node.children.flatMap((child) => {
        if (child.type === 'text' && child.value !== undefined) {
          // With one group in the pattern, every second part is a number.
          return child.value.split(inText).flatMap((value, index) => {
            if (value === '') return [];
            const text = { type: 'text', value };
            return [index % 2 === 1 ? linkTo(value, text) : text];
          });
        }
        if (child.type === 'inlineCode' && child.value !== undefined) {
          const value = child.value.trim();
          return [whole.test(value) ? linkTo(value, child) : child];
        }
        visit(child);
        return [child];
      });
    };

    visit(tree);
  };
}

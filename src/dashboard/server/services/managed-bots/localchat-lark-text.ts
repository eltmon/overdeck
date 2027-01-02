/** PAN-8196: an answer for Feishu and Lark, which read its Markdown in a `md` element. */
import { redactMessageText } from '../../../../lib/secret-redaction.js';
import { splitMessage } from '../google-chat-text.js';

/** No secret goes out, and no tag in an answer calls a person. */
export const safeLarkText = (text: string): string => redactMessageText(text).replace(/<(?=\/?at\b)/gi, '<\u200b');

/** A post holds 30 KB with everything around the words. */
export const splitLarkText = (markdown: string): readonly string[] => splitMessage(markdown);

/** An image in the Markdown must be one that was uploaded before, or the whole post is refused. So it becomes a link. */
export const larkMarkdown = (text: string): string => text.replace(/!(?=\[[^\]\n]*\]\()/g, '');

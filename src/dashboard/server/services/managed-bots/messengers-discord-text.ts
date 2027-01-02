/** PAN-8195: an answer for Discord, which reads most of its Markdown. */
import { redactMessageText } from '../../../../lib/secret-redaction.js';
import { splitMessage } from '../google-chat-text.js';

/** No secret goes out. Who is notified is said with every post as well (`allowed_mentions`): nobody. */
export const safeDiscordText = (text: string): string => redactMessageText(text).replace(/@(?=everyone\b|here\b)/g, '@\u200b').replace(/<(?=[@#]|\/\w)/g, '<\u200b');

/** Discord takes 2,000 characters in one message. */
export const splitDiscordText = (markdown: string): readonly string[] => splitMessage(markdown, { maxBytes: 2_000, maxParts: 10 });

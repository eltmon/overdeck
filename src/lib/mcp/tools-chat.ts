/**
 * The chat tools of a conversation that is connected to a Slack channel or a Google Chat space. It names files for its
 * answer to a message (PAN-8250), and it prepares a message of its own (PAN-8348). They go out at once (PAN-8465), unless
 * the operator chose to look at messages of Overdeck first; then they decide, with a press or with a rule for the person
 * (PAN-8410), and a conversation never learns whether there is a rule.
 * Agent-only, because both act for the calling conversation.
 */
import { errorResult, optionalString, requiredString, routeResult, type OverdeckTool } from './tool.js';

const attachChatFiles: OverdeckTool = {
  name: 'attach_chat_files',
  title: 'Attach chat files',
  description:
    'Send files with your answer to a message from a connected chat, for example a finished patch. The message says which files its answer can have: Slack takes pictures, PDF and text files; Google Chat takes every kind. There a text file up to about 25 KB becomes a message with its whole content, and any other file a link on overdeck.ai, which everybody who has it can download for 7 days. Call it before your turn ends, with the id of the chat message and every file: each call replaces the files of the call before, and an empty list takes all back. The files are copied now. It answers which ones were kept, and why the others were not. They go out with your answer, unless your operator chose to look first. Nobody may check them again, so name only files that everybody there may have.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'The id of the chat message, as the message says it.' },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'Paths of files in your project or your scratch folder; relative ones start at your working directory. At most 10 files of 5 MB each and 20 MB in all.',
      },
    },
    required: ['message', 'files'],
  },
  async run(args, ctx) {
    const message = requiredString(args, 'message');
    if (!message.ok) return message.error;
    const files = args['files'];
    if (!Array.isArray(files) || !files.every((file) => typeof file === 'string')) return errorResult('files must be a list of paths');
    return routeResult(await ctx.api.request('POST', '/api/self/chat-answer-files', { message: message.value, files }));
  },
};

const prepareChatMessage: OverdeckTool = {
  name: 'prepare_chat_message',
  title: 'Prepare a chat message',
  description:
    'Prepare a message for the Slack channel or Google Chat space that is connected to this conversation, for something that comes later than your answer, such as a file that you promised. It goes out at once, and the answer says whether it was sent or why not. Only when your operator chose to look at messages first does it wait for them; then one message waits for each place, a newer one takes its place, and you do not hear what they decide. Nobody may check it again, so write only what everybody there may read. Without reply_to it starts a new message; with it, it goes into the thread of that earlier message. Google Chat folds replies away, so leave reply_to out when everybody should see it. Files follow the rules of attach_chat_files and are copied now. It answers which files were kept, and why the others were not. For the answer to a message that you work on now, just write it, unless Overdeck asks you to send it with this tool.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'The message, in plain text or Markdown, for everybody in the place. At most 10,000 characters. Needed unless you name files.' },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'Paths of files in your project or your scratch folder; relative ones start at your working directory. At most 10 files of 5 MB each and 20 MB in all. In Google Chat a text file up to about 25 KB goes out as text, and any other file as a link that everybody who has it can download for 7 days.',
      },
      reply_to: { type: 'string', description: 'The id of an earlier chat message, as that message says it. The message goes into its thread.' },
      place: { type: 'string', description: 'The name or the id of the connected place. Needed only when this conversation has several and reply_to is not there.' },
    },
  },
  async run(args, ctx) {
    const text = optionalString(args, 'text');
    if (!text.ok) return text.error;
    const replyTo = optionalString(args, 'reply_to');
    if (!replyTo.ok) return replyTo.error;
    const place = optionalString(args, 'place');
    if (!place.ok) return place.error;
    const files = args['files'] ?? [];
    if (!Array.isArray(files) || !files.every((file) => typeof file === 'string')) return errorResult('files must be a list of paths');
    if (!text.value?.trim() && files.length === 0) return errorResult('give a text, files or both');
    return routeResult(await ctx.api.request('POST', '/api/self/chat-messages', { text: text.value, files, replyTo: replyTo.value, place: place.value }));
  },
};

export const CHAT_TOOLS: readonly OverdeckTool[] = [attachChatFiles, prepareChatMessage];

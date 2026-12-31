/**
 * The chat tool (PAN-8250): a conversation that answers a message of its connected Slack channel or Google Chat
 * space names files for that answer. Agent-only, because the answer is the one of the calling conversation.
 */
import { errorResult, requiredString, routeResult, type OverdeckTool } from './tool.js';

const attachChatFiles: OverdeckTool = {
  name: 'attach_chat_files',
  title: 'Attach chat files',
  description:
    'Send files with your answer to a message from a connected chat, for example a finished patch. The message says which files its answer can have: Slack takes pictures, PDF and text files; Google Chat takes only text files, such as a patch or source code, up to about 25 KB, and each one becomes a message with its whole content. Call it before your turn ends, with the id of the chat message and every file: each call replaces the files of the call before, and an empty list takes all back. The files are copied now. It answers which ones were kept, and why the others were not. Your operator looks at them before they are sent.',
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

export const CHAT_TOOLS: readonly OverdeckTool[] = [attachChatFiles];

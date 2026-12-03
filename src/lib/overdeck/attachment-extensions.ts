/**
 * Conversation attachment file types (leaf module). The upload path
 * (conversation-message.ts) and the attachment GET route's resolver
 * (services/conversation-attachments.ts) both read these lists; keeping them in a
 * leaf avoids an import cycle between the two (PAN-5852).
 */
export const IMAGE_ATTACHMENT_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'] as const;

export const ALLOWED_ATTACHMENT_EXTENSIONS = [
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.jsonl',
  '.log',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.html',
  '.css',
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.py',
  '.sh',
  '.bash',
  '.sql',
  '.diff',
  '.patch',
  '.ini',
  '.conf',
  '.cfg',
  '.pdf',
] as const;

import { useQueryClient } from '@tanstack/react-query';
import { MessageCircle } from 'lucide-react';
import { useConversationFacts } from '../../lib/issueBuilders';
import type { CommandPaletteProps, PaletteAction } from '../CommandPalette';
import { resolveEffectiveProjectKey, type RegisteredProjectLite } from '../CommandDeck/projectsData';
import { conversationOriginLabel, matchesConversationOriginFilter, type ConversationOriginFilter } from '../palette-conversation-hits';

/** Use the same rows as the sidebar. A vault copy has no live conversation route. */
export function useRecentConversations(
  enabled: boolean, origin: ConversationOriginFilter, open: CommandPaletteProps['onOpenConversationHit'],
): PaletteAction[] {
  const { data } = useConversationFacts(rows => rows);
  const client = useQueryClient();
  if (!enabled || !data || !open) return [];
  const projects = client.getQueryData<RegisteredProjectLite[]>(['registered-projects']) ?? [];
  return data.filter(row => row.origin !== 'vault' && matchesConversationOriginFilter(row.startedBy, origin))
    .map(row => {
      const projectKey = resolveEffectiveProjectKey(row, projects);
      const label = row.title?.trim() || row.name;
      return {
        id: 'recent-' + row.name,
        label,
        icon: MessageCircle,
        group: 'Conversations',
        meta: [projectKey, conversationOriginLabel(row), row.harness, row.model].filter((value): value is string => !!value),
        sortTs: row.lastActivityAt ?? row.lastAttachedAt ?? row.createdAt,
        onSelect: () => void open({
          sessionId: row.claudeSessionId ?? row.name, conversationId: row.name,
          projectKey, projectId: '', byteOffset: null, label,
        }),
      };
    });
}

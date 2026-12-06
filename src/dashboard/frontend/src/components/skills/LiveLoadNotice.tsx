/**
 * PAN-6152 FR-16: after a pack or pack-skill save on the Skills page, say that running conversations
 * get the change at their next launch, and offer to load it into them now.
 *
 * Accepting posts a refresh apply to each running Claude Code conversation in scope, at most three
 * at a time (NFR-4), and shows one line per answer. A refresh reloads current settings and stores
 * nothing on the conversation. Codex conversations are listed as needing a restart and get no
 * request: the notice never restarts a conversation (D-3).
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { cn } from '../../lib/utils';
import formStyles from '../shared/ModalForm.module.css';
import { fetchRunningConversations, refreshConversationSkills, refreshSentence, runLimited, type RunningSkillConversation } from './liveLoad';

const MAX_IN_FLIGHT = 3;

export interface LiveLoadNoticeProps {
  projectKey?: string;
  issueId?: string;
  onDismiss: () => void;
}

const labelOf = (conversation: RunningSkillConversation) => conversation.title ?? conversation.name;

export function LiveLoadNotice({ projectKey, issueId, onDismiss }: LiveLoadNoticeProps) {
  const query = useQuery({
    queryKey: ['skill-running-conversations', projectKey ?? null, issueId ?? null],
    queryFn: () => fetchRunningConversations(projectKey, issueId),
    staleTime: 0,
    retry: false,
  });
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<Array<{ name: string; text: string }>>([]);
  const conversations = query.data ?? [];
  const hot = conversations.filter(conversation => conversation.apply === 'hot');
  const restart = conversations.filter(conversation => conversation.apply === 'restart');

  const loadAll = async () => {
    setRunning(true);
    setResults([]);
    // refreshConversationSkills never rejects (it answers { ok: false } instead), so no finally is needed.
    await runLimited(hot, MAX_IN_FLIGHT, conversation => refreshConversationSkills(conversation.name), (conversation, answer) => {
      setResults(prev => [...prev, { name: conversation.name, text: refreshSentence(answer, labelOf(conversation)) }]);
    });
    setRunning(false);
  };

  return (
    <div role="status" data-testid="live-load-notice" className="space-y-1.5 rounded-lg border border-border bg-card px-3 py-2 text-xs leading-5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-body-foreground">Running conversations get this change at their next launch.</p>
        {hot.length > 0 && (
          <button type="button" className={formStyles.button} disabled={running} onClick={() => void loadAll()}>
            Load into {hot.length} running conversation{hot.length === 1 ? '' : 's'} now
          </button>
        )}
        <button type="button" className={cn(formStyles.button, 'ml-auto')} onClick={onDismiss}>
          Dismiss
        </button>
      </div>
      {(restart.length > 0 || results.length > 0) && (
        <ul className="space-y-0.5 text-muted-foreground">
          {results.map(result => <li key={`result:${result.name}`}>{result.text}</li>)}
          {restart.map(conversation => (
            <li key={`restart:${conversation.name}`}>{labelOf(conversation)} needs a restart to load it.</li>
          ))}
        </ul>
      )}
    </div>
  );
}

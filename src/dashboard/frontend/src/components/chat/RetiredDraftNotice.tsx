/**
 * PAN-8044: above a new conversation's draft when the last picked or the default model is no longer
 * offered. The draft already holds the successor; Dismiss keeps it as this browser's pick.
 */
import { useState } from 'react';
import { RetiredModelNotice } from '../shared/RetiredModelNotice';
import { MODEL_STORAGE_KEY, retiredChoiceBehind } from './retiredChoice';

export function RetiredDraftNotice({ model }: { model: string }) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const retired = retiredChoiceBehind(model);
  if (!retired || retired === dismissed) return null;
  return (
    <RetiredModelNotice
      className="mb-2 rounded-lg border border-border bg-card px-3 py-2"
      modelId={retired}
      onDismiss={() => {
        try { localStorage.setItem(MODEL_STORAGE_KEY, model); } catch { /* storage unavailable */ }
        setDismissed(retired);
      }}
    />
  );
}

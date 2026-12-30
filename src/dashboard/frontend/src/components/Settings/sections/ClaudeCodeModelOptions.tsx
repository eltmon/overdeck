import { RetiredModelOption } from '../../shared/RetiredModelNotice';
import { CLAUDE_CODE_HIDDEN_PROVIDERS, MODELS_BY_PROVIDER, type OpenRouterFavoriteModel } from '../modelCatalog';

/**
 * Options for a model that runs as a `claude -p` one-shot (compaction, titles, handoff documents,
 * background AI). A provider Claude Code cannot run (Google, PAN-7431) is hidden and disabled: a
 * saved value still shows its name, but nobody can pick one. `value` is the saved model: one that is
 * no longer offered gets an option of its own.
 */
export function ClaudeCodeModelOptions({ openRouterFavoriteModels, value }: { openRouterFavoriteModels: OpenRouterFavoriteModel[]; value?: string }) {
  return (
    <>
      <RetiredModelOption value={value} />
      {Object.entries(MODELS_BY_PROVIDER).flatMap(([providerId, provider]) => {
        const hidden = CLAUDE_CODE_HIDDEN_PROVIDERS.has(providerId);
        return provider.models.map((model) => (
          <option key={model.id} value={model.id} hidden={hidden} disabled={hidden}>{provider.name} — {model.name}</option>
        ));
      })}
      {openRouterFavoriteModels.map((model) => (
        <option key={model.id} value={model.id}>OpenRouter — {model.name}</option>
      ))}
    </>
  );
}

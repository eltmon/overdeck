import { useId } from 'react';
import type { ReactNode } from 'react';
import type { OpenRouterFavoriteModel } from '../modelCatalog';
import type { ModelId, SettingsConfig } from '../types';
import { AutoSettleIdleRow } from './AutoSettleIdleRow';
import { RetiredModelNotice } from '../../shared/RetiredModelNotice';
import { ClaudeCodeModelOptions } from './ClaudeCodeModelOptions';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

interface ConversationSettingsSectionProps {
  children: ReactNode;
  formData: SettingsConfig;
  onSettingsChange: (next: SettingsConfig) => void;
  openRouterFavoriteModels: OpenRouterFavoriteModel[];
}

export function ConversationSettingsSection({
  children,
  formData,
  onSettingsChange,
  openRouterFavoriteModels,
}: ConversationSettingsSectionProps) {
  const fieldId = useId();
  const handleCompactionModelChange = (modelId: ModelId) => {
    onSettingsChange({
      ...formData,
      conversations: {
        ...formData.conversations,
        compaction_model: modelId,
      },
    });
  };

  const handleTitleModelChange = (modelId: ModelId) => {
    onSettingsChange({
      ...formData,
      conversations: {
        ...formData.conversations,
        title_model: modelId,
      },
    });
  };

  const handleHandoffAuthorModelChange = (modelId: ModelId | undefined) => {
    onSettingsChange({
      ...formData,
      conversations: {
        ...formData.conversations,
        handoff_author_model: modelId,
      },
    });
  };

  const handleManualCompactModeChange = (mode: 'claude-code' | 'overdeck-native') => {
    onSettingsChange({
      ...formData,
      conversations: {
        ...formData.conversations,
        manual_compact_mode: mode,
      },
    });
  };

  const handleRichCompactionChange = (enabled: boolean) => {
    onSettingsChange({
      ...formData,
      conversations: {
        ...formData.conversations,
        rich_compaction: enabled,
      },
    });
  };

  return (
    <section {...settingsPlaceProps('conversations')} className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4">
        {settingsPlaceLabel('conversations')}
      </h2>
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <label htmlFor={`${fieldId}-compaction-model`} className="text-sm font-medium text-foreground">Compaction model</label>
            <p className="text-xs text-muted-foreground mt-0.5">Used for native compaction and fork summaries</p>
          </div>
          <select
            id={`${fieldId}-compaction-model`}
            value={formData.conversations?.compaction_model || 'claude-haiku-5-5'}
            onChange={(e) => handleCompactionModelChange(e.target.value as ModelId)}
            className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary max-w-[200px]"
          >
            <ClaudeCodeModelOptions openRouterFavoriteModels={openRouterFavoriteModels} value={formData.conversations?.compaction_model} />
          </select>
        </div>
        <RetiredModelNotice className="px-4 pb-2" modelId={formData.conversations?.compaction_model} onUse={(modelId) => handleCompactionModelChange(modelId as ModelId)} />

        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <label htmlFor={`${fieldId}-title-generation-model`} className="text-sm font-medium text-foreground">Title generation model</label>
            <p className="text-xs text-muted-foreground mt-0.5">Generates conversation titles from first message</p>
          </div>
          <select
            id={`${fieldId}-title-generation-model`}
            value={formData.conversations?.title_model || 'claude-haiku-5-5'}
            onChange={(e) => handleTitleModelChange(e.target.value as ModelId)}
            className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary max-w-[200px]"
          >
            <ClaudeCodeModelOptions openRouterFavoriteModels={openRouterFavoriteModels} value={formData.conversations?.title_model} />
          </select>
        </div>
        <RetiredModelNotice className="px-4 pb-2" modelId={formData.conversations?.title_model} onUse={(modelId) => handleTitleModelChange(modelId as ModelId)} />

        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">{settingsPlaceLabel('conversations-handoff-model')}</span>
            <p className="text-xs text-muted-foreground mt-0.5">Writes external handoff documents. Without one, the source conversation's own model does.</p>
          </div>
          <select
            {...settingsPlaceProps('conversations-handoff-model')}
            aria-label={settingsPlaceLabel('conversations-handoff-model')}
            value={formData.conversations?.handoff_author_model || ''}
            onChange={(e) => handleHandoffAuthorModelChange(e.target.value ? (e.target.value as ModelId) : undefined)}
            className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary max-w-[200px]"
          >
            <option value="">Source conversation's model</option>
            <ClaudeCodeModelOptions openRouterFavoriteModels={openRouterFavoriteModels} value={formData.conversations?.handoff_author_model} />
          </select>
        </div>
        <RetiredModelNotice className="px-4 pb-2" modelId={formData.conversations?.handoff_author_model} onUse={(modelId) => handleHandoffAuthorModelChange(modelId as ModelId)} />

        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <label htmlFor={`${fieldId}-compact-handling`} className="text-sm font-medium text-foreground">/compact handling</label>
            <p className="text-xs text-muted-foreground mt-0.5">
              {(formData.conversations?.manual_compact_mode || 'claude-code') === 'claude-code'
                ? 'Pass through to Claude Code'
                : 'Overdeck-native compaction'}
            </p>
          </div>
          <select
            id={`${fieldId}-compact-handling`}
            value={formData.conversations?.manual_compact_mode || 'claude-code'}
            onChange={(e) => handleManualCompactModeChange(e.target.value as 'claude-code' | 'overdeck-native')}
            className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
          >
            <option value="claude-code">Pass through</option>
            <option value="overdeck-native">Native compaction</option>
          </select>
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Rich summaries</span>
            <p className="text-xs text-muted-foreground mt-0.5">
              9-section verbose format (higher token usage)
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={!!formData.conversations?.rich_compaction}
            aria-label="Toggle rich summaries"
            onClick={() => handleRichCompactionChange(!formData.conversations?.rich_compaction)}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${
              formData.conversations?.rich_compaction ? 'bg-primary' : 'bg-muted'
            }`}
          >
            <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              formData.conversations?.rich_compaction ? 'translate-x-[18px]' : 'translate-x-[3px]'
            }`} />
          </button>
        </div>

        <AutoSettleIdleRow />

        {children}
      </div>
    </section>
  );
}

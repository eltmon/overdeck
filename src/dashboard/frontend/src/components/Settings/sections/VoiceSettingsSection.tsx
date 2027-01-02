import { useState, useId } from 'react';
import { Eye, Mic } from 'lucide-react';
import type { VoiceHardwareSettings, VoiceSettings } from '../types';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

interface VoiceSettingsSectionProps {
  voiceFormData: VoiceSettings;
  voiceHardwareSettings: VoiceHardwareSettings;
  onVoiceSettingsChange: (next: VoiceSettings, opts?: { debounce?: boolean }) => void;
  onVoiceHardwareSettingsChange: (next: VoiceHardwareSettings) => void;
}

export function VoiceSettingsSection({
  voiceFormData,
  voiceHardwareSettings,
  onVoiceSettingsChange,
  onVoiceHardwareSettingsChange,
}: VoiceSettingsSectionProps) {
  const fieldId = useId();
  const [showVoiceApiKey, setShowVoiceApiKey] = useState(false);

  const handleVoiceProviderChange = (provider: VoiceSettings['stt']['provider']) => {
    onVoiceSettingsChange({
      ...voiceFormData,
      stt: {
        ...voiceFormData.stt,
        provider,
      },
    });
  };

  const handleMoonshineModelChange = (model: string) => {
    onVoiceSettingsChange({
      ...voiceFormData,
      stt: {
        ...voiceFormData.stt,
        moonshine: { model },
      },
    });
  };

  const handleGoogleCloudApiKeyChange = (apiKey: string) => {
    onVoiceSettingsChange({
      ...voiceFormData,
      stt: {
        ...voiceFormData.stt,
        googleCloud: {
          ...voiceFormData.stt.googleCloud,
          apiKey,
        },
      },
    }, { debounce: true });
  };

  const handleGoogleCloudModelChange = (model: string) => {
    onVoiceSettingsChange({
      ...voiceFormData,
      stt: {
        ...voiceFormData.stt,
        googleCloud: {
          ...voiceFormData.stt.googleCloud,
          model,
        },
      },
    });
  };

  const handleAutoPresoProviderChange = (provider: VoiceSettings['autopreso']['provider']) => {
    onVoiceSettingsChange({
      ...voiceFormData,
      autopreso: {
        ...voiceFormData.autopreso,
        provider,
      },
    });
  };

  const handleAutoPresoModelChange = (model: string) => {
    onVoiceSettingsChange({
      ...voiceFormData,
      autopreso: {
        ...voiceFormData.autopreso,
        model,
      },
    }, { debounce: true });
  };

  const handleVoiceHardwareChange = <K extends keyof VoiceHardwareSettings>(
    key: K,
    value: VoiceHardwareSettings[K],
  ) => {
    onVoiceHardwareSettingsChange({
      ...voiceHardwareSettings,
      [key]: value,
    });
  };

  return (
    <section {...settingsPlaceProps('voice')} className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4 flex items-center gap-2">
        <Mic className="w-4 h-4 text-muted-foreground" />
        {settingsPlaceLabel('voice')}
      </h2>
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <label htmlFor={`${fieldId}-stt-provider`} className="text-sm font-medium text-foreground">STT provider</label>
            <p className="text-xs text-muted-foreground mt-0.5">
              Speech-to-text backend used by the voice widget and AutoPreso
            </p>
          </div>
          <select
            id={`${fieldId}-stt-provider`}
            value={voiceFormData.stt.provider}
            onChange={(e) => handleVoiceProviderChange(e.target.value as VoiceSettings['stt']['provider'])}
            className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
          >
            <option value="moonshine">Moonshine</option>
            <option value="google-cloud">Google Cloud STT</option>
          </select>
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <label htmlFor={`${fieldId}-autopreso-provider`} className="text-sm font-medium text-foreground">AutoPreso provider</label>
            <p className="text-xs text-muted-foreground mt-0.5">
              Whiteboard agent backend used for live diagram updates
            </p>
          </div>
          <select
            id={`${fieldId}-autopreso-provider`}
            value={voiceFormData.autopreso.provider}
            onChange={(e) => handleAutoPresoProviderChange(e.target.value as VoiceSettings['autopreso']['provider'])}
            className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
          >
            <option value="openai">OpenAI</option>
            <option value="codex">Codex</option>
            <option value="ollama">Ollama</option>
          </select>
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <label htmlFor={`${fieldId}-autopreso-model`} className="text-sm font-medium text-foreground">AutoPreso model</label>
            <p className="text-xs text-muted-foreground mt-0.5">
              Model passed to the whiteboard agent
            </p>
          </div>
          <input
            id={`${fieldId}-autopreso-model`}
            type="text"
            value={voiceFormData.autopreso.model}
            onChange={(e) => handleAutoPresoModelChange(e.target.value)}
            placeholder="gpt-4.1-mini"
            className="w-[260px] bg-background border border-border rounded-md px-2.5 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary focus:border-primary"
          />
        </div>

        {voiceFormData.stt.provider === 'moonshine' ? (
          <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
            <div className="min-w-0">
              <label htmlFor={`${fieldId}-moonshine-model`} className="text-sm font-medium text-foreground">Moonshine model</label>
              <p className="text-xs text-muted-foreground mt-0.5">
                Tiny is faster; base is more accurate
              </p>
            </div>
            <select
              id={`${fieldId}-moonshine-model`}
              value={voiceFormData.stt.moonshine.model}
              onChange={(e) => handleMoonshineModelChange(e.target.value)}
              className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
            >
              <option value="tiny">Tiny</option>
              <option value="base">Base</option>
            </select>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
              <div className="min-w-0">
                <label htmlFor={`${fieldId}-google-cloud-api-key`} className="text-sm font-medium text-foreground">Google Cloud API key</label>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Used only when Google Cloud STT is selected
                </p>
              </div>
              <div className="relative w-[260px] shrink-0">
                <input
                  id={`${fieldId}-google-cloud-api-key`}
                  type={showVoiceApiKey ? 'text' : 'password'}
                  value={voiceFormData.stt.googleCloud.apiKey}
                  onChange={(e) => handleGoogleCloudApiKeyChange(e.target.value)}
                  placeholder="Google Cloud API key"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-form-type="other"
                  className="w-full bg-background border border-border rounded-md px-2.5 py-1.5 pr-8 text-xs font-mono focus:ring-1 focus:ring-primary focus:border-primary text-foreground"
                />
                {voiceFormData.stt.googleCloud.apiKey && (
                  <button
                    type="button"
                    onClick={() => setShowVoiceApiKey(!showVoiceApiKey)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    aria-label={showVoiceApiKey ? 'Hide Google Cloud API key' : 'Show Google Cloud API key'}
                  >
                    <Eye className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
              <div className="min-w-0">
                <label htmlFor={`${fieldId}-google-cloud-model`} className="text-sm font-medium text-foreground">Google Cloud model</label>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Recognition model passed to Google Cloud STT
                </p>
              </div>
              <select
                id={`${fieldId}-google-cloud-model`}
                value={voiceFormData.stt.googleCloud.model}
                onChange={(e) => handleGoogleCloudModelChange(e.target.value)}
                className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
              >
                <option value="latest_long">Latest long</option>
                <option value="latest_short">Latest short</option>
                <option value="command_and_search">Command and search</option>
              </select>
            </div>
          </>
        )}

        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <label htmlFor={`${fieldId}-input-device`} className="text-sm font-medium text-foreground">Input device</label>
            <p className="text-xs text-muted-foreground mt-0.5">
              Browser microphone device ID stored on this machine
            </p>
          </div>
          <input
            id={`${fieldId}-input-device`}
            type="text"
            value={voiceHardwareSettings.inputDevice}
            onChange={(e) => handleVoiceHardwareChange('inputDevice', e.target.value)}
            placeholder="Default microphone"
            className="w-[260px] bg-background border border-border rounded-md px-2.5 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary focus:border-primary"
          />
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <label htmlFor={`${fieldId}-output-device`} className="text-sm font-medium text-foreground">Output device</label>
            <p className="text-xs text-muted-foreground mt-0.5">
              Browser speaker device ID stored on this machine
            </p>
          </div>
          <input
            id={`${fieldId}-output-device`}
            type="text"
            value={voiceHardwareSettings.outputDevice}
            onChange={(e) => handleVoiceHardwareChange('outputDevice', e.target.value)}
            placeholder="Default speaker"
            className="w-[260px] bg-background border border-border rounded-md px-2.5 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary focus:border-primary"
          />
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Voice volume</span>
            <p className="text-xs text-muted-foreground mt-0.5">
              Playback volume stored on this machine
            </p>
          </div>
          <div className="flex items-center gap-3 w-[260px] shrink-0">
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={voiceHardwareSettings.volume}
              onChange={(e) => handleVoiceHardwareChange('volume', Number(e.target.value))}
              aria-label="Voice volume"
              className="flex-1 accent-primary"
            />
            <span className="text-xs text-muted-foreground tabular-nums w-9 text-right">
              {Math.round(voiceHardwareSettings.volume * 100)}%
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}

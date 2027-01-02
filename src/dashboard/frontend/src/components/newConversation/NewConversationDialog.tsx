/**
 * "New conversation with options" (PAN-4486): a modal for one launch's model,
 * harness, effort, context opt-outs, skills, linked issue and working
 * directory. Every choice applies to this conversation only: the dialog keeps
 * its own state and never writes the sidebar's stored model, harness, effort
 * or context choices (FR-5), so the next quick create is unchanged.
 *
 * After a create it opens the conversation through its `/conv/<id>` route
 * (D6); the Command Deck's deep-link effect selects it.
 *
 * PAN-4918: model and harness follow each other through the pairing rules
 * (`harnessModelPairing.ts`); an automatic change says so under the fields,
 * and Create stays off while the harness cannot run the model.
 *
 * PAN-7493: the first message is a full composer (pictures, files, voice, `@`, `$`,
 * `/`) and a stored draft. Its files go to this machine only.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Folder } from 'lucide-react';
import { toast } from 'sonner';
import { EFFORT_LEVELS } from '@overdeck/contracts';
import { cn } from '../../lib/utils';
import { Modal } from '../shared/Modal';
import { HARNESS_OPTIONS, HarnessSelect, ModelSelect, pickerEffortLevels, useAvailableModels, type Harness, type PickerModel } from '../shared/ModelPicker';
import { loadStoredHarness, loadStoredModel, MODEL_EFFORT_SUPPORT } from '../chat/ModelPicker';
import { fetchRegisteredProjects, type RegisteredProject } from '../CommandDeck/UnknownProjectState';
import { buildConversationUrl } from '../../App/routes';
import { ConversationSkillsField, summarizeSkills, useConversationSkillGroups } from './ConversationSkillsField';
import { IssuePickerField } from './IssuePickerField';
import { buildNewConversationPayload, createConversationWithOptions, createFleetConversation, fetchEffortDefault } from './newConversationApi';
import { useNewConversationDialogStore, type NewConversationPreset } from './newConversationDialogStore';
import { MachineField, type MachineChoice, parseNeedsInput, THIS_MACHINE, useMachineCwdHint } from './MachineField';
import styles from './NewConversationDialog.module.css';
import { FallbackModelNotice } from '../chat/FallbackModelNotice';
import { RetiredDraftNotice } from '../chat/RetiredDraftNotice';
import { getDefaultConversationModel } from '../chat/defaultConversationModel';
import { useSettingsQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { defaultModelForHarness, harnessForModelPick, modelFitsHarness, orderGroupsForHarness, type PairingContext } from './harnessModelPairing';
import { ComposerBody } from '../chat/ComposerBody';
import { ComposerAttachButton, ComposerVoiceButton } from '../chat/ComposerInputButtons';
import { useImageLightboxStore } from '../chat/ImageLightbox';
import { textInBox } from '../chat/uploadsBeforeSend';
import { useFirstMessageComposer, type FirstMessageRequest } from '../chat/useFirstMessageComposer';
import { saveDraft } from '../../lib/composerDraft';
import { getConversationAttachments } from '../../lib/composerStore';
import { rememberFirstMessage } from '../../lib/firstMessage';
import { forgetFirstMessageDraft } from '../../lib/firstMessageDraft';
import { handOverComposerCommand } from '../../lib/pendingComposerCommand';

/** D7: match the preset by yaml key, then by display name. */
function resolvePreset(projects: readonly RegisteredProject[], preset: string | undefined): RegisteredProject | undefined {
  if (!preset) return undefined;
  return projects.find((project) => project.key === preset) ?? projects.find((project) => project.name === preset);
}

function effortLevelsFor(model: string): readonly string[] {
  return pickerEffortLevels(model) ?? MODEL_EFFORT_SUPPORT[model as keyof typeof MODEL_EFFORT_SUPPORT] ?? EFFORT_LEVELS;
}

/**
 * PAN-7493 (D-8): the first message is a draft per project the dialog was opened
 * for. Opened with a given message, it starts from that message each time.
 */
function openDraft({ message, projectKey }: NewConversationPreset): string {
  if (!message) return `new-conversation:${projectKey ?? 'none'}`;
  const draftKey = 'new-conversation:preset';
  forgetFirstMessageDraft(draftKey);
  saveDraft(draftKey, message);
  return draftKey;
}

export function NewConversationDialogHost() {
  const open = useNewConversationDialogStore((s) => s.open);
  const preset = useNewConversationDialogStore((s) => s.preset);
  const close = useNewConversationDialogStore((s) => s.close);
  if (!open) return null;
  return <NewConversationDialog preset={preset} onClose={close} />;
}

export function NewConversationDialog({ preset = {}, onClose }: { preset?: NewConversationPreset; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { groups, harnessPolicy } = useAvailableModels();
  const { data: settings } = useSettingsQuery();
  const pairing: PairingContext = { groups, harnessPolicy, settings };
  const { data: projects, isFetched: projectsFetched } = useQuery({
    queryKey: ['registered-projects'],
    queryFn: fetchRegisteredProjects,
    staleTime: 60000,
  });

  const [projectKey, setProjectKey] = useState<string | null>(null);
  const [presetApplied, setPresetApplied] = useState(false);
  const [cwd, setCwd] = useState(preset.cwd ?? '');
  const [model, setModel] = useState(() => loadStoredModel());
  const [harness, setHarness] = useState<Harness>(() => loadStoredHarness());
  const [effort, setEffort] = useState<string | null>(null);
  const [effortTouched, setEffortTouched] = useState(false);
  const [bareContext, setBareContext] = useState(false);
  const [skipClaudeMd, setSkipClaudeMd] = useState(false);
  const [skillOverrides, setSkillOverrides] = useState<Record<string, boolean>>({});
  const [issueId, setIssueId] = useState<string | null>(preset.issueId ?? null);
  const [draftKey] = useState(() => openDraft(preset));
  const [machine, setMachine] = useState<MachineChoice>(THIS_MACHINE);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // PAN-4918 D-7: says what an automatic model or harness change did; cleared on the next manual pick.
  const [pairingNote, setPairingNote] = useState<string | null>(null);
  // The model as of the last change in this event: a fallback notice sets the model and then the
  // harness in one handler, before the state update renders.
  const latestModel = useRef(model);

  const whereHeadingId = useId();
  const agentHeadingId = useId();
  const taskHeadingId = useId();
  const contextHeadingId = useId();
  const skillsHeadingId = useId();
  const projectId = useId();
  const cwdId = useId();
  const modelLabelId = useId();
  const harnessLabelId = useId();
  const effortLabelId = useId();
  const issueLabelId = useId();
  const messageLabelId = useId();
  const bareLabelId = useId();
  const bareDescId = useId();
  const skipMdLabelId = useId();
  const skipMdDescId = useId();
  const skillsPanelId = useId();
  const blockedId = useId();

  const project = useMemo(() => projects?.find((p) => p.key === projectKey), [projects, projectKey]);
  const cwdHint = useMachineCwdHint(machine, project ? (project.name ?? project.key) : null);

  const skillsQuery = useConversationSkillGroups(projectKey ?? undefined, issueId ?? undefined);
  const [skillsOpen, setSkillsOpen] = useState(() => Object.keys(skillOverrides).length > 0);
  const skillsSummary = skillsQuery.data ? summarizeSkills(skillsQuery.data, skillOverrides) : null;

  useEffect(() => {
    if (presetApplied || !projectsFetched) return;
    const presetProject = resolvePreset(projects ?? [], preset.projectKey);
    if (presetProject) {
      setProjectKey(presetProject.key);
      setCwd(preset.cwd ?? presetProject.path);
    }
    setPresetApplied(true);
  }, [presetApplied, projectsFetched, projects, preset.projectKey, preset.cwd]);

  const effortLevels = effortLevelsFor(model);
  const effortSupported = effortLevels.length > 0;
  const { data: effortDefault } = useQuery({
    queryKey: ['new-conversation-effort-default', model, harness, issueId ?? ''],
    queryFn: () => fetchEffortDefault({ model, harness, issueId }),
    enabled: effortSupported,
  });

  // The resolved default applies until the operator picks an effort.
  useEffect(() => {
    if (effortTouched || !effortDefault) return;
    setEffort(effortDefault.effort);
  }, [effortTouched, effortDefault]);

  const harnessLabelOf = (id: Harness) => HARNESS_OPTIONS.find((h) => h.id === id)?.label ?? id;
  const modelLabelOf = (id: string, row?: PickerModel) => row?.label ?? groups.flatMap((g) => g.models).find((m) => m.id === id)?.label ?? id;

  // A picked effort the new model does not support falls back to the default.
  const applyModel = (next: string) => {
    latestModel.current = next;
    setModel(next);
    if (effort && !effortLevelsFor(next).includes(effort)) {
      setEffortTouched(false);
      setEffort(null);
    }
  };

  // PAN-4918 D-5: a picked model moves the harness when its row requires one or the harness cannot run it.
  const chooseModel = (next: string, row?: PickerModel) => {
    applyModel(next);
    const nextHarness = harnessForModelPick(next, row, harness, pairing);
    if (nextHarness === harness) {
      setPairingNote(null);
      return;
    }
    setHarness(nextHarness);
    const label = harnessLabelOf(nextHarness);
    setPairingNote(`${modelLabelOf(next, row)} runs on ${label}, so the harness is now ${label}.`);
  };

  // PAN-4918 D-4: a picked harness that cannot run the model switches the model to the harness default.
  // HarnessSelect re-sends the current harness when policy denies the pair; that changes nothing.
  const chooseHarness = (next: Harness) => {
    if (next === harness) return;
    setHarness(next);
    setPairingNote(null);
    const current = latestModel.current;
    if (modelFitsHarness(next, current, pairing)) return;
    const replacement = defaultModelForHarness(next, pairing, getDefaultConversationModel() || null);
    if (replacement === null) return;
    applyModel(replacement);
    setPairingNote(`${harnessLabelOf(next)} can't run ${modelLabelOf(current)}, so the model is now ${modelLabelOf(replacement)}.`);
  };

  // PAN-4918 D-8: no create request with a pair the harness cannot run.
  const pairFits = modelFitsHarness(harness, model, pairing);

  const chooseProject = (key: string) => {
    const next = projects?.find((p) => p.key === key);
    setProjectKey(next ? next.key : null);
    setCwd(next?.path ?? '');
    // PAN-4743: Fly (new VM) needs a project; clearing it resets the choice to this machine.
    if (!next && machine.machine === 'fly') setMachine(THIS_MACHINE);
  };

  const elsewhere = machine.machine !== '';

  const create = async (request: FirstMessageRequest) => {
    // Checked again: a wait for uploads can end after another model or machine was chosen.
    if (!pairFits || (elsewhere && request.attachments)) return;
    setSubmitting(true);
    try {
      const payload = buildNewConversationPayload({
        projectKey,
        projectPath: project?.path ?? null,
        cwd,
        model,
        harness,
        effort: effortSupported ? (effort ?? effortDefault?.effort ?? null) : null,
        bareContext,
        skipClaudeMd,
        skillOverrides,
        issueId,
        message: request.message ?? '',
        attachments: request.attachments,
        draftId: request.draftId,
      });
      // PAN-4651 D-4651-23: another machine, or Auto, goes through the fleet route.
      let route: string;
      if (!elsewhere) {
        const created = await createConversationWithOptions(payload);
        // PAN-7143: keep the first message in the browser until the transcript has it.
        rememberFirstMessage(created, { text: request.message, attachments: request.attachments });
        if (request.command !== undefined) handOverComposerCommand(created.name, request.command);
        route = `/conv/${created.id}`;
      } else {
        const created = await createFleetConversation(payload, machine.machine, parseNeedsInput(machine.needs));
        if (created.reason) toast(created.reason);
        route = buildConversationUrl(created.conversation);
      }
      forgetFirstMessageDraft(draftKey);
      onClose();
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      window.history.pushState({}, '', route);
      window.dispatchEvent(new PopStateEvent('popstate'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const composer = useFirstMessageComposer({
    draftKey,
    model,
    harness,
    projectKey: projectKey ?? undefined,
    projectLabel: project?.name,
    busy: submitting,
    onSubmit: (request) => void create(request),
  });
  const { body } = composer;
  // D-6: the fleet route carries text only.
  const filesStayHere = elsewhere && composer.fileCount > 0;

  /** Create and Enter in the first message. */
  const submit = () => {
    if (composer.sendDisabled || !pairFits) return;
    setError(null);
    if (!elsewhere) composer.submit();
    // Another machine takes the text as typed, also a command.
    else if (getConversationAttachments(body.storeKey).length === 0) void create({ message: textInBox(draftKey) });
  };

  // The picture viewer closes on the window, after the dialog has seen the key.
  const keepOpenBehindPicture = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && useImageLightboxStore.getState().image) event.preventDefault();
  };

  const harnessLabel = HARNESS_OPTIONS.find((h) => h.id === harness)?.label ?? harness;
  const footerSummary = [
    model,
    harnessLabel,
    ...(effortSupported ? [effort ?? effortDefault?.effort ?? '…'] : []),
    projectKey ?? 'No project',
  ].join(' · ');

  const shownError = error ?? composer.error;
  const blocked = !pairFits
    ? `${harnessLabel} can't run ${modelLabelOf(model)}. Pick another model or harness.`
    : filesStayHere
      ? 'Attached files stay on this machine. Remove them, or choose This machine.'
      : null;

  return (
    <Modal
      title="New conversation"
      description="These choices apply to this conversation only. Your sidebar defaults stay the same."
      onClose={onClose}
      dismissible={!submitting}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      onKeyDown={keepOpenBehindPicture}
      pinned={shownError
        ? <p role="alert" className={styles.error}>{shownError}</p>
        : blocked
          ? <p id={blockedId} role="status" className={styles.blocked} data-component={pairFits ? 'files-blocked' : 'pair-blocked'}>{blocked}</p>
          : (submitting && machine.machine === 'fly' ? <p role="status" className={styles.summary}>Starting a Fly machine. This takes a few minutes.</p> : null)}
      footer={<>
        <p className={styles.summary} data-component="new-conversation-summary">{footerSummary}</p>
        <button type="button" className={styles.button} onClick={onClose} disabled={submitting}>Cancel</button>
        <button
          type="submit"
          className={styles.primaryButton}
          aria-label="Create conversation"
          aria-describedby={blocked && !shownError ? blockedId : undefined}
          disabled={composer.sendDisabled || blocked !== null}
        >
          {submitting ? (machine.machine === 'fly' ? 'Starting…' : 'Creating…') : 'Create'}
        </button>
      </>}
    >
      <section className={styles.section} aria-labelledby={whereHeadingId}>
        <h3 id={whereHeadingId} className={styles.sectionTitle}>Where it runs</h3>
        <div className={styles.grid}>
          <label htmlFor={projectId} className={styles.label}>Project</label>
          <div className={styles.field}>
            <select
              id={projectId}
              className={styles.select}
              value={projectKey ?? ''}
              onChange={(e) => chooseProject(e.target.value)}
            >
              <option value="">No project</option>
              {(projects ?? []).map((p) => (
                <option key={p.key} value={p.key}>{p.name ?? p.key}</option>
              ))}
            </select>
            <ChevronDown size={14} className={styles.chev} />
          </div>

          <MachineField value={machine} onChange={setMachine} hasProject={projectKey !== null} />

          <label htmlFor={cwdId} className={styles.label}>Working directory</label>
          <div className={styles.field}>
            <span className={styles.lead} aria-hidden="true"><Folder size={14} /></span>
            <input
              id={cwdId}
              className={cn(styles.input, styles.mono)}
              spellCheck={false}
              value={cwdHint === null ? cwd : ''}
              disabled={!projectKey || cwdHint !== null}
              placeholder={cwdHint ?? (projectKey ? '' : 'Default working directory')}
              title={cwdHint ?? undefined}
              onChange={(e) => setCwd(e.target.value)}
            />
          </div>
        </div>
      </section>

      <section className={styles.section} aria-labelledby={agentHeadingId}>
        <h3 id={agentHeadingId} className={styles.sectionTitle}>Agent</h3>
        <FallbackModelNotice model={model} harness={harness} onModelChange={applyModel} onHarnessChange={chooseHarness} />
        <RetiredDraftNotice model={model} />
        <div className={styles.grid}>
          <span id={modelLabelId} className={styles.label}>Model</span>
          <ModelSelect
            labelId={modelLabelId}
            label="Model"
            value={model}
            onChange={chooseModel}
            groups={orderGroupsForHarness(groups, harness, settings)}
            selectedHarness={harness}
          />

          <span id={harnessLabelId} className={styles.label}>Harness</span>
          <HarnessSelect labelId={harnessLabelId} value={harness} onChange={chooseHarness} modelId={model} harnessPolicy={harnessPolicy} />
          {pairingNote && (
            <p role="status" className={cn(styles.hint, styles.pairingNote)} data-component="pairing-note">{pairingNote}</p>
          )}

          <span id={effortLabelId} className={styles.label}>Effort</span>
          {effortSupported ? (
            <div className={styles.effortRow}>
              <div role="radiogroup" aria-labelledby={effortLabelId} className={styles.segmented}>
                {effortLevels.map((level) => {
                  const isDefault = effortDefault?.effort === level;
                  return (
                    <button
                      key={level}
                      type="button"
                      role="radio"
                      aria-checked={effort === level}
                      data-default={isDefault ? 'true' : undefined}
                      className={styles.segment}
                      onClick={() => { setEffort(level); setEffortTouched(true); }}
                    >
                      {level}
                      {isDefault && <span className={styles.defaultDot} aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
              {effortDefault && (
                <span className={styles.hint}>
                  Default: {effortDefault.effort} ({effortDefault.source})
                  {effortDefault.clamped ? ` · clamped from ${effortDefault.requested}` : ''}
                </span>
              )}
            </div>
          ) : (
            <span className={styles.hint}>Not supported by this model</span>
          )}
        </div>
      </section>

      <section className={styles.section} aria-labelledby={taskHeadingId}>
        <h3 id={taskHeadingId} className={styles.sectionTitle}>Task<span className={styles.aside}>Both optional</span></h3>
        <div className={styles.grid}>
          <span id={issueLabelId} className={styles.label}>Linked issue</span>
          <IssuePickerField value={issueId} onChange={setIssueId} labelId={issueLabelId} />

          <span id={messageLabelId} className={cn(styles.label, styles.full)}>First message</span>
          <ComposerBody
            body={body}
            className={cn(styles.message, styles.full, 'field-frame')}
            attachInputTestId="new-conversation-attach-input"
            editor={{
              ...composer.editor,
              placeholder: 'Sent as soon as the conversation starts',
              aria: { labelledBy: messageLabelId },
              onCommandKeyDown: submit,
            }}
            canSendWithout={!composer.nothingToSend}
            onSendWithout={submit}
            voice={{
              onSendDirect: (spoken) => {
                if (!spoken.trim()) return;
                body.insertVoiceText(spoken);
                submit();
              },
            }}
            toolbar={(
              <div className={styles.messageBar}>
                <ComposerAttachButton body={body} disabled={composer.sendDisabled} />
                <ComposerVoiceButton body={body} disabled={composer.sendDisabled} />
              </div>
            )}
          />
        </div>
      </section>

      <section className={styles.section} aria-labelledby={contextHeadingId}>
        <h3 id={contextHeadingId} className={styles.sectionTitle}>Context</h3>
        <div className={styles.option}>
          <span className={styles.optionLabel}><span id={bareLabelId}>No context</span></span>
          <button
            type="button"
            role="switch"
            aria-checked={bareContext}
            aria-labelledby={bareLabelId}
            aria-describedby={bareDescId}
            className={styles.switch}
            onClick={() => setBareContext((v) => !v)}
          />
          <p id={bareDescId} className={styles.optionDescription}>
            New conversations start without Overdeck context: no bundled rules, session briefing, memory injection or resume message. Faster to spawn.
          </p>
        </div>
        {harness === 'claude-code' && (
          <div className={styles.option}>
            <span className={styles.optionLabel}>
              <span id={skipMdLabelId}>Skip CLAUDE.md</span>
              <span className={styles.tag}>Claude Code</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={skipClaudeMd}
              aria-labelledby={skipMdLabelId}
              aria-describedby={skipMdDescId}
              className={styles.switch}
              onClick={() => setSkipClaudeMd((v) => !v)}
            />
            <p id={skipMdDescId} className={styles.optionDescription}>
              Claude Code skips <code>~/.claude/CLAUDE.md</code>, project CLAUDE.md files and auto memory (<code>CLAUDE_CODE_DISABLE_CLAUDE_MDS</code>).
            </p>
          </div>
        )}
      </section>

      <section className={styles.section} aria-labelledby={skillsHeadingId}>
        <h3 id={skillsHeadingId} className={styles.sectionTitle}>Skills</h3>
        <div className={styles.skillsSummary}>
          <p className={styles.skillsText}>
            {skillsSummary === null ? (skillsQuery.isError ? 'Skills unavailable' : 'Loading skills…') : <>
              {skillsSummary.on} of {skillsSummary.total} skills on{' '}
              <span className={styles.skillsAside}>
                {skillsSummary.overrides === 0
                  ? '· inherited from project and global settings, no overrides'
                  : `· ${skillsSummary.overrides} ${skillsSummary.overrides === 1 ? 'override' : 'overrides'} in this conversation`}
              </span>
            </>}
          </p>
          {(skillsSummary !== null || skillsQuery.isError) && (
            <button
              type="button"
              className={styles.linkButton}
              aria-expanded={skillsOpen}
              aria-controls={skillsPanelId}
              onClick={() => setSkillsOpen((v) => !v)}
            >
              {skillsOpen ? 'Done' : 'Customize'}
            </button>
          )}
        </div>
        <div id={skillsPanelId} className={styles.skillsPanel} hidden={!skillsOpen}>
          <ConversationSkillsField
            projectKey={projectKey ?? undefined}
            issueId={issueId ?? undefined}
            value={skillOverrides}
            onChange={setSkillOverrides}
          />
        </div>
      </section>
    </Modal>
  );
}

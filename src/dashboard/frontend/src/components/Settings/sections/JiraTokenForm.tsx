/**
 * The API token form of the Jira box (PAN-8217 WI-3). **Check and save** sends the token to the dashboard,
 * which tries it at Jira and saves it only when Jira accepts it. The answer names the account, or the field
 * that is wrong. The typed values live in the box, so they survive every change around the form.
 */
import { type ReactNode, useEffect, useId, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { fetchTrackerStatus } from '../../../App/api';
import { apiError, isOk } from '../anywhere/anywhereApi';
import { INTEGRATIONS_QUERY_KEY, saveJiraToken, type JiraBindingsView, type JiraTokenKeys } from '../anywhere/integrationsApi';

const TOKEN_PAGE = 'https://id.atlassian.com/manage-profile/security/api-tokens';
const INPUT = 'w-full bg-background border border-border rounded-md px-2.5 py-1.5 text-xs font-mono focus:ring-1 focus:ring-primary focus:border-primary text-foreground disabled:opacity-50';

/** What the person typed; an absent field shows what is known. */
export interface JiraTokenValues {
  readonly site?: string;
  readonly email?: string;
  readonly token?: string;
}

interface JiraTokenFormProps {
  readonly typed: JiraTokenValues;
  onTyped(patch: JiraTokenValues): void;
  /** What Settings holds now; the token is masked. */
  readonly saved: JiraTokenKeys;
  /** Which sign-in each site uses, as shown; null when it is not known. */
  readonly bindings: JiraBindingsView | null;
  /** Each new number puts the focus into the first empty field. */
  readonly focusRequest: number;
  onSaved(keys: JiraTokenKeys): void;
}

/** The address as the server will read it: https when it names no scheme. */
function siteUrl(site: string): URL | null {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(site.trim()) ? site.trim() : `https://${site.trim()}`);
  } catch {
    return null;
  }
}

/** The configured address of the first Jira site that needs a repair, for a form that was opened without one. */
function useProblemSite(): string | null {
  const { data } = useQuery({ queryKey: ['tracker-status'], queryFn: fetchTrackerStatus, retry: false, staleTime: 60_000 });
  const rows = data?.configured.flatMap((tracker) => tracker.jiraSites ?? []) ?? [];
  return rows.find((row) => row.repair !== null && row.address !== null)?.address ?? null;
}

export function JiraTokenForm({ typed, onTyped, saved, bindings, focusRequest, onSaved }: JiraTokenFormProps) {
  const queryClient = useQueryClient();
  const problemSite = useProblemSite();
  const form = useRef<HTMLFormElement>(null);
  const site = typed.site ?? problemSite ?? saved.jira_base_url ?? '';
  const email = typed.email ?? saved.jira_email ?? '';
  const token = typed.token ?? '';
  const url = site.trim() === '' ? null : siteUrl(site);
  const dataCenter = url !== null && !url.hostname.endsWith('.atlassian.net');

  const save = useMutation({
    mutationFn: () => saveJiraToken({
      site,
      email,
      token: token === '' && saved.jira ? null : token,
      expectedPreviousId: bindings?.sites.find((entry) => entry.site === url?.origin)?.workspaceId ?? null,
    }),
    // These run with the props of the newest render, so a setting changed during the check is kept.
    onSuccess: (result) => {
      if (isOk(result)) {
        onTyped({ site: result.body.site, token: undefined });
        onSaved(result.body.keys);
        void queryClient.invalidateQueries({ queryKey: ['tracker-status'] });
      }
      void queryClient.invalidateQueries({ queryKey: INTEGRATIONS_QUERY_KEY });
    },
  });
  const done = save.data !== undefined && isOk(save.data) ? save.data.body : null;
  const refusal = save.data !== undefined && !isOk(save.data) ? save.data : null;
  const wrongField = (refusal?.body as { field?: unknown } | null | undefined)?.field;
  const error = refusal ? apiError(refusal) : save.error?.message ?? null;
  const errorAt = (field: keyof JiraTokenValues): string | null => (wrongField === field ? error : null);
  const generalError = error !== null && !['site', 'email', 'token'].includes(String(wrongField)) ? error : null;

  useEffect(() => {
    if (focusRequest === 0) return;
    const fields = [...(form.current?.querySelectorAll('input') ?? [])];
    (fields.find((field) => field.value === '' && field.dataset['optional'] === undefined) ?? fields[0])?.focus();
  }, [focusRequest]);

  useEffect(() => {
    if (typeof wrongField === 'string') form.current?.querySelector<HTMLInputElement>(`input[name="jira-${wrongField}"]`)?.focus();
  }, [save.submittedAt, wrongField]);

  const type = (patch: JiraTokenValues) => {
    save.reset();
    // From the first edit on, what is typed belongs to the site that shows, whatever the status says later.
    onTyped(site === '' ? patch : { site, ...patch });
  };

  return (
    <form
      ref={form}
      data-component="jira-token-form"
      className="mt-3 space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!save.isPending) save.mutate();
      }}
    >
      <Field label="Jira site" name="site" value={site} placeholder="https://acme.atlassian.net" disabled={save.isPending} error={errorAt('site')} onChange={(next) => type({ site: next })} />
      <Field
        label="E-mail" name="email" value={email} placeholder="you@company.com" disabled={save.isPending} optional={dataCenter} error={errorAt('email')}
        onChange={(next) => type({ email: next })}
        hint={dataCenter ? 'Not needed for Jira Data Center' : null}
      />
      <Field
        label={dataCenter ? 'Personal access token' : 'API token'} name="token" value={token} secret disabled={save.isPending} error={errorAt('token')}
        onChange={(next) => type({ token: next })}
        hint={(
          <>
            {saved.jira && 'A token is saved. Leave this empty to use it for a site that it already serves. '}
            {!dataCenter && (
              <a href={TOKEN_PAGE} target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-2">
                Create an API token at Atlassian
              </a>
            )}
          </>
        )}
      />
      <button type="submit" className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-colors disabled:opacity-50" disabled={save.isPending}>
        {save.isPending ? 'Checking…' : 'Check and save'}
      </button>
      {generalError !== null && <p role="alert" className="text-xs text-destructive">{generalError}</p>}
      {done !== null && (
        <p role="status" className="break-words text-xs text-foreground">
          {`Signed in to ${new URL(done.site).host}${done.name === null ? '' : ` as ${done.name}`}. The token is saved.`}
        </p>
      )}
      <p className="text-xs text-muted-foreground">Overdeck keeps one Jira token and uses it for every site without its own sign-in.</p>
    </form>
  );
}

interface FieldProps {
  readonly label: string;
  readonly name: keyof JiraTokenValues;
  readonly value: string;
  readonly placeholder?: string;
  readonly secret?: boolean;
  readonly optional?: boolean;
  readonly disabled: boolean;
  readonly hint?: ReactNode;
  readonly error: string | null;
  onChange(value: string): void;
}

function Field({ label, name, value, placeholder, secret, optional, disabled, hint, error, onChange }: FieldProps) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-xs text-foreground">{label}</label>
      <input
        id={id}
        name={`jira-${name}`}
        type={secret ? 'password' : 'text'}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error !== null}
        aria-describedby={`${id}-hint ${id}-error`}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-lpignore="true"
        data-1p-ignore="true"
        data-form-type="other"
        {...(optional ? { 'data-optional': '' } : {})}
        className={INPUT}
      />
      {hint && <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>}
      {error !== null && <p id={`${id}-error`} role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

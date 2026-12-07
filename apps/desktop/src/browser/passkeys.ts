// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/Passkeys.ts @ 1773b175cbc
/**
 * PAN-6050 WI-20 (P14 D-15, checkpoint CP-14.4): Touch ID passkeys for native browser tabs.
 *
 * Part A of t3code's Passkeys.ts only (the guest bridge backend is not ported). On a packaged
 * macOS build whose package.json carries `overdeckWebAuthn.touchIdKeychainAccessGroup` (the mac
 * build injects it when the signing identity provides the `keychain-access-groups`
 * entitlement), desktop main calls `app.configureWebAuthn({ touchID: { keychainAccessGroup } })`
 * once after `ready`. That creates and uses app-local Touch ID passkeys, not iCloud Keychain
 * ones. Each native partition handles `select-webauthn-account`: one account is chosen without
 * a dialog (the Touch ID prompt that follows confirms it), several open a picker, and the
 * callback runs exactly once. Without the group nothing is configured (CP-14.4 fallback), and
 * the server's passkey line says Touch ID needs a signed desktop build.
 *
 * Adapted from t3code: plain functions instead of an Effect service; the metadata key is
 * `overdeckWebAuthn`; the dialog copy is plain English (Overdeck has no i18n layer here).
 */
import type { MessageBoxOptions, MessageBoxReturnValue, SelectWebauthnAccountDetails, Session, WebAuthnAccount } from "electron";

export interface PasskeyEnvironment {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  /** Reads the packaged app's package.json text. */
  readonly readPackageJson: () => string | null;
}

/** The Touch ID keychain group of a packaged macOS build, or undefined (nothing to configure). */
export function touchIdKeychainGroup(environment: PasskeyEnvironment): string | undefined {
  if (environment.platform !== "darwin" || !environment.isPackaged) return undefined;
  try {
    const parsed = JSON.parse(environment.readPackageJson() ?? "null") as { overdeckWebAuthn?: { touchIdKeychainAccessGroup?: unknown } } | null;
    const group = parsed?.overdeckWebAuthn?.touchIdKeychainAccessGroup;
    return typeof group === "string" && group !== "" ? group : undefined;
  } catch {
    return undefined;
  }
}

/** Configures Touch ID once; true when Electron accepted it. */
export function configureTouchIdPasskeys(
  app: { configureWebAuthn: (options: { touchID: { keychainAccessGroup: string } }) => void },
  group: string | undefined,
  warn: (message: string) => void = (message) => console.warn(message),
): boolean {
  if (group === undefined) return false;
  try {
    app.configureWebAuthn({ touchID: { keychainAccessGroup: group } });
    return true;
  } catch (error) {
    warn(`[desktop/passkeys] Touch ID passkeys for native tabs could not be enabled (keychain group ${group}): ${String(error)}`);
    return false;
  }
}

const accountLabel = (account: WebAuthnAccount) =>
  account.displayName && account.name && account.displayName !== account.name
    ? `${account.displayName} (${account.name})`
    : (account.name ?? account.displayName ?? "Unnamed passkey");

export interface AccountPickerDeps {
  readonly showMessageBox: (options: MessageBoxOptions) => Promise<Pick<MessageBoxReturnValue, "response">>;
}

/** The credential the operator picks: the only one without a dialog, else from a picker. */
export async function chooseAccount(details: Pick<SelectWebauthnAccountDetails, "accounts" | "relyingPartyId">, deps: AccountPickerDeps): Promise<string | undefined> {
  const [onlyAccount] = details.accounts;
  // The Touch ID prompt that follows already asks the user to confirm.
  if (details.accounts.length === 1) return onlyAccount?.credentialId;
  const { response } = await deps.showMessageBox({
    type: "none",
    message: "Choose a passkey",
    detail: details.relyingPartyId,
    buttons: [...details.accounts.map(accountLabel), "Cancel"],
    cancelId: details.accounts.length,
    defaultId: 0,
    noLink: true,
  });
  return details.accounts[response]?.credentialId;
}

const sessionsWithPicker = new WeakSet<object>();

/** Handles `select-webauthn-account` on a native partition, once per session. */
export function installAccountPicker(session: Pick<Session, "on">, deps: AccountPickerDeps): void {
  if (sessionsWithPicker.has(session)) return;
  sessionsWithPicker.add(session);
  session.on("select-webauthn-account", (_event, details, callback) => {
    // The request stays pending until the callback runs, so it must run exactly once.
    let answered = false;
    const answer = (credentialId?: string) => {
      if (answered) return;
      answered = true;
      callback(credentialId);
    };
    void chooseAccount(details, deps).then(answer, () => answer());
  });
}

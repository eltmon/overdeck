/**
 * The account service's `AccountRpc` binding as this Worker sees it, typed structurally (PAN-4293).
 * A leaf module: env.ts and account.ts both import it, so neither imports the other's types in a
 * cycle (PAN-5701).
 */

export type AccountVerifyResult =
  | {
    ok: true;
    userId: string;
    githubId: number;
    deviceId: string;
    /** PAN-5700: the environment the device token was minted for; '' or absent when none was recorded. */
    environmentId?: string;
    entitlement?: { plan: string; maxDevices: number | null; relay?: boolean };
  }
  | { ok: false; error: 'invalid_token' | 'device_revoked' | 'grant_expired' | 'account_deleted' };

/**
 * `deviceStatus` (PAN-5701). `entitlement` is the account's plan now (PAN-8156); an older account Worker, or an
 * account that may not sign in any more, reports none.
 */
export interface AccountDeviceStatus {
  active: boolean;
  tokenHash?: string;
  entitlement?: { plan: string; relay?: boolean; maxDevices?: number | null };
}

export interface AccountBinding {
  verifyDevice(token: string): Promise<AccountVerifyResult>;
  /**
   * PAN-5701: whether a device may still hold open sockets. On a service binding a missing method
   * still resolves to a callable that throws, so an older account Worker shows up as an RPC error
   * (retried, and after a day the socket reconnects and re-verifies).
   */
  deviceStatus?(deviceId: string): Promise<AccountDeviceStatus>;
  /** PAN-6957: redeems an owner-check code from account.overdeck.ai; an older account Worker makes the call throw. */
  redeemConnectCode?(input: { code: string; codeVerifier: string; redirectUri: string; state: string }): Promise<
    { ok: true; userId: string; githubLogin: string } | { ok: false; error: 'invalid_request' | 'invalid_grant' | 'access_denied' }
  >;
}

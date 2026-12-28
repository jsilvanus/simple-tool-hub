// Readiness of a capability that needs a connected account, for one user (docs/mcp-gateway-plan.md
// section 8). Pure: the caller passes the user's account rows, so this never touches the database.
//
// States: `ready` (one usable account, or a usable default), `select_account` (several usable accounts and
// no default), `connect_account` (no usable account; `reconnect` says an account exists but needs
// reconnecting), and `unavailable` (the server is down, the provider is not configured, or there is no
// signed-in user). A capability that needs no account is `ready` or `unavailable` by its server alone.

/** @typedef {'ready' | 'connect_account' | 'select_account' | 'unavailable'} Readiness */
/**
 * @typedef {{ id: string, providerId: string, label: string, state: string, isDefault: boolean, isAgent?: boolean }} AccountRow
 * @typedef {{ id: string, label: string }} AccountRef
 */

/**
 * The accounts the AI may use. Once the user has an active agent account for a provider, the person's own
 * accounts for that provider are hidden from the AI (the agent is the account the AI works through). The
 * account page still lists every account: this is only for what the AI sees and may choose.
 * @template {{ providerId: string, state: string, isAgent?: boolean }} T
 * @param {readonly T[]} rows
 * @returns {T[]}
 */
export function aiVisibleAccounts(rows) {
  const agentProviders = new Set(rows.filter((row) => row.isAgent === true && row.state === 'active').map((row) => row.providerId));
  return rows.filter((row) => !(agentProviders.has(row.providerId) && row.isAgent !== true));
}

/**
 * @param {{
 *   providerId: string,
 *   accounts: readonly AccountRow[],
 *   serverUp: boolean,
 *   providerKnown: boolean,
 *   signedIn: boolean,
 * }} input
 * @returns {{ readiness: Readiness, accounts: AccountRef[], reconnect: boolean }}
 */
export function accountReadiness({ providerId, accounts, serverUp, providerKnown, signedIn }) {
  const mine = aiVisibleAccounts(accounts).filter((account) => account.providerId === providerId);
  const usable = mine.filter((account) => account.state === 'active');
  const accountRefs = usable.map((account) => ({ id: account.id, label: account.label }));
  // A suspended or reauthorization_required account is not usable, but the user can fix it by reconnecting.
  const reconnect = mine.some((account) => account.state !== 'active');
  if (!signedIn || !serverUp || !providerKnown) return { readiness: 'unavailable', accounts: accountRefs, reconnect: false };
  if (usable.length === 0) return { readiness: 'connect_account', accounts: accountRefs, reconnect };
  if (usable.length === 1 || usable.some((account) => account.isDefault)) {
    return { readiness: 'ready', accounts: accountRefs, reconnect };
  }
  return { readiness: 'select_account', accounts: accountRefs, reconnect };
}

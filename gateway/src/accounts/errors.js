/**
 * A connected-account failure. `code` is a fixed string (never provider content) so it is safe to log
 * and to show as a status. Routes map the codes to HTTP statuses.
 *
 * Codes: invalid_provider, not_found, state_rejected, exchange_failed, missing_subject,
 * provider_unavailable, suspended, reauthorization_required, refresh_failed, token_unreadable.
 */
export class AccountError extends Error {
  /** @param {string} code @param {string} [message] */
  constructor(code, message = code) {
    super(message);
    this.name = 'AccountError';
    this.code = code;
  }
}

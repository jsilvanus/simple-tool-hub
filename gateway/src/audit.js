// Audit events for capability invocations. One info line per invoke, with a fixed set of fields.
// Arguments, results, tokens and emails never reach this module, so they cannot be logged here.
// See docs/mcp-gateway-plan.md section 11.

/**
 * @typedef {'ok' | 'tool_error' | 'denied' | 'invalid' | 'rate_limited' | 'timeout' | 'error' | 'handoff' | 'select_account'} AuditOutcome
 * @typedef {{
 *   sub: string,
 *   capability: string,
 *   server: string | null,
 *   outcome: AuditOutcome,
 *   durationMs: number,
 *   errorClass?: string,
 * }} InvokeAudit
 */

/**
 * Writes one audit line. Only the listed fields are emitted; `errorClass` is a fixed code, never a
 * downstream message.
 * @param {{ info: Function }} logger
 * @param {InvokeAudit} event
 */
export function auditInvoke(logger, event) {
  /** @type {Record<string, unknown>} */
  const line = {
    audit: 'invoke',
    sub: event.sub,
    capability: event.capability,
    server: event.server,
    outcome: event.outcome,
    durationMs: event.durationMs,
  };
  if (event.errorClass !== undefined) line.errorClass = event.errorClass;
  logger.info(line, 'audit');
}

/**
 * Connected-account lifecycle events: connect, refresh_failed, disconnect, suspend, reactivate, and the
 * hand-off (handoff_started when a connect link is issued, handoff_completed when the connection it started
 * completes). Carries the account id and the provider id, never a label, a subject claim, a token, a URL or
 * a provider message. The pending connection id is the only other identifier, and only for hand-off events.
 * `sub` is the gateway user id (an identifier, never an email).
 * @typedef {'connect' | 'refresh_failed' | 'disconnect' | 'suspend' | 'reactivate' | 'handoff_started' | 'handoff_completed'} AccountEvent
 * @typedef {{ event: AccountEvent, sub: string, accountId: string | null, providerId: string, errorClass?: string, pendingId?: string }} AccountAudit
 */

/**
 * @param {{ info: Function }} logger
 * @param {AccountAudit} event
 */
export function auditAccount(logger, event) {
  /** @type {Record<string, unknown>} */
  const line = {
    audit: 'account',
    event: event.event,
    sub: event.sub,
    accountId: event.accountId,
    provider: event.providerId,
  };
  if (event.errorClass !== undefined) line.errorClass = event.errorClass;
  if (event.pendingId !== undefined) line.pendingId = event.pendingId;
  logger.info(line, 'audit');
}

// Audit events for capability invocations. One info line per invoke, with a fixed set of fields.
// Arguments, results, tokens and emails never reach this module, so they cannot be logged here.
// See docs/mcp-gateway-plan.md section 11.

/**
 * @typedef {'ok' | 'tool_error' | 'denied' | 'invalid' | 'rate_limited' | 'timeout' | 'error'} AuditOutcome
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

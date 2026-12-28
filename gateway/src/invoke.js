// invoke_capability: the one path from an AI client to a downstream tool. Re-checks permission on
// every call, validates arguments against the pinned input schema, calls the downstream server with
// a timeout and the client's cancellation, translates failures into tool errors, caps the result
// size and writes one audit line. See docs/mcp-gateway-plan.md sections 4, 11 and Phase 5.
import ajvModule from 'ajv/dist/2020.js';
import pino from 'pino';
import { ProtocolError, SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { auditInvoke } from './audit.js';
import { DownstreamUnavailableError } from './downstream/manager.js';
import { AccountError } from './accounts/errors.js';
import { aiVisibleAccounts } from './accounts/readiness.js';
import { accountProviderOf } from './config.js';

export const DEFAULT_RATE_LIMIT_PER_MIN = 60;
export const DEFAULT_MAX_CONCURRENT = 4;
export const ANONYMOUS_KEY = 'anonymous';
/** Compiled validators kept in memory; the oldest is dropped beyond this. */
export const VALIDATOR_CACHE_MAX = 256;
/** Ajv errors reported back to the caller. */
export const MAX_ARGUMENT_ISSUES = 5;
/** Bytes kept free in a truncated result for the appended notes. */
export const TRUNCATION_RESERVE_BYTES = 512;

/**
 * The answer for an unknown, hidden or unavailable capability. The same for all three.
 * @returns {import('@modelcontextprotocol/server').CallToolResult}
 */
export function notFound() {
  return { isError: true, content: [{ type: 'text', text: 'Capability not found.' }] };
}

/**
 * Provider error codes (docs/capability-provider-v1.md section 2.4) and the gateway's code for each.
 * Any other code is `unavailable`.
 */
const PROVIDER_ERROR_CODES = Object.freeze({
  unknown_capability: 'not_found',
  invalid_arguments: 'invalid_arguments',
  account_required: 'account_required',
  forbidden: 'forbidden',
  unavailable: 'unavailable',
});

/** @param {unknown} code */
export function mapProviderErrorCode(code) {
  return typeof code === 'string' && Object.hasOwn(PROVIDER_ERROR_CODES, code)
    ? PROVIDER_ERROR_CODES[/** @type {keyof typeof PROVIDER_ERROR_CODES} */ (code)]
    : 'unavailable';
}

/**
 * The answer for a `requiresAccount` capability when there is no signed-in gateway user to connect an
 * account for (AUTH_MODE=none, or an anonymous caller), or the provider is not configured.
 * @returns {import('@modelcontextprotocol/server').CallToolResult & { structuredContent: { error: string, status: string, message: string } }}
 */
export function accountUnavailable() {
  const message = 'this capability needs a connected account, which is not available yet';
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: 'unavailable', status: 'unavailable', message },
  };
}

/**
 * A tool error with a fixed code. `structuredContent` carries the code for machine callers.
 * @param {string} code
 * @param {string} message
 * @returns {import('@modelcontextprotocol/server').CallToolResult & { structuredContent: { error: string, message: string } }}
 */
export function toolError(code, message) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: code, message },
  };
}

/** @param {string | undefined} raw @param {number} fallback @param {string} name */
function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new Error(`Invalid gateway config: ${name} must be a positive integer`);
  }
  return Number(raw);
}

/**
 * Per-user limits from the environment: GATEWAY_RATE_LIMIT_PER_MIN (calls per sliding minute) and
 * GATEWAY_MAX_CONCURRENT (calls in flight at once).
 * @param {NodeJS.ProcessEnv} [env]
 */
export function parseInvokeLimits(env = process.env) {
  return {
    perMinute: parsePositiveInt(env.GATEWAY_RATE_LIMIT_PER_MIN, DEFAULT_RATE_LIMIT_PER_MIN, 'GATEWAY_RATE_LIMIT_PER_MIN'),
    maxConcurrent: parsePositiveInt(env.GATEWAY_MAX_CONCURRENT, DEFAULT_MAX_CONCURRENT, 'GATEWAY_MAX_CONCURRENT'),
  };
}

/** @param {unknown} value */
function bytesOf(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * The longest prefix of `text` (whole code points) whose text block fits in `budget` bytes.
 * @param {string} text
 * @param {number} budget
 */
function fitText(text, budget) {
  const overhead = bytesOf({ type: 'text', text: '' });
  let used = overhead;
  let out = '';
  for (const ch of text) {
    // JSON-escaped size of one code point, without its two quotes.
    const cost = bytesOf(ch) - 2;
    if (used + cost > budget) break;
    used += cost;
    out += ch;
  }
  return out;
}

/**
 * The three fields the gateway passes through from a downstream result.
 * @param {{ content?: any[], structuredContent?: any, isError?: boolean }} result
 * @returns {{ content: any[], structuredContent?: any, isError?: boolean }}
 */
function passThrough(result) {
  /** @type {{ content: any[], structuredContent?: any, isError?: boolean }} */
  const out = { content: result.content ?? [] };
  if (result.structuredContent !== undefined) out.structuredContent = result.structuredContent;
  if (result.isError !== undefined) out.isError = result.isError;
  return out;
}

/**
 * Applies the per-result byte cap. A result within the cap is passed through (content,
 * structuredContent, isError). Otherwise structuredContent is dropped, text is cut to fit,
 * non-text blocks that do not fit are replaced by a short note, and a final note states the cap.
 * `isError` is kept.
 * @param {{ content?: any[], structuredContent?: any, isError?: boolean }} result
 * @param {number} maxBytes
 * @returns {{ content: any[], structuredContent?: any, isError?: boolean }}
 */
export function capResult(result, maxBytes) {
  const whole = passThrough(result);
  if (bytesOf(whole) <= maxBytes) return whole;

  let budget = maxBytes - TRUNCATION_RESERVE_BYTES;
  let cut = false;
  /** @type {any[]} */
  const content = [];
  for (const block of result.content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const cost = bytesOf(block);
      if (cost <= budget) {
        content.push(block);
        budget -= cost;
        continue;
      }
      cut = true;
      const text = fitText(block.text, budget);
      if (text.length > 0) content.push({ type: 'text', text });
      budget = 0;
      continue;
    }
    const cost = bytesOf(block);
    if (cost <= budget) {
      content.push(block);
      budget -= cost;
      continue;
    }
    cut = true;
    const note = `[${String(block?.type ?? 'unknown')} content omitted: it did not fit the ${maxBytes} byte result limit]`;
    content.push({ type: 'text', text: note });
    budget -= bytesOf({ type: 'text', text: note });
  }
  if (cut) {
    content.push({ type: 'text', text: `[result truncated at ${maxBytes} bytes]` });
  }
  /** @type {{ content: any[], isError?: boolean }} */
  const out = { content };
  if (whole.isError !== undefined) out.isError = whole.isError;
  return out;
}

/** Strips control characters and caps the length, for text that came from a validator message. */
function clean(text, max) {
  // eslint-disable-next-line no-control-regex
  const flat = String(text).replace(/[\u0000-\u001f\u007f]/g, ' ');
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

/**
 * A short, value-free summary of Ajv errors: the path and the rule message, at most
 * MAX_ARGUMENT_ISSUES of them.
 * @param {readonly { instancePath?: string, message?: string }[] | null | undefined} errors
 */
export function summariseIssues(errors) {
  const list = errors ?? [];
  const shown = list.slice(0, MAX_ARGUMENT_ISSUES).map((e) => {
    const where = e.instancePath ? clean(e.instancePath, 100) : 'arguments';
    return `${where} ${clean(e.message ?? 'is invalid', 120)}`;
  });
  const more = list.length - shown.length;
  const tail = more > 0 ? `; and ${more} more` : '';
  return `${shown.join('; ')}${tail}`;
}

/**
 * Compiled-validator cache keyed by the pinned schema hash. A schema that does not compile is
 * cached as `validate: null`, so the compile is not retried on every call.
 */
function createValidatorCache() {
  // The 2020 build is CommonJS; `.default` is the class under both Node's ESM and TypeScript interop.
  const Ajv2020 = /** @type {any} */ (ajvModule).default;
  // addUsedSchema off: two tools may share an `$id`, and each schema is compiled on its own.
  const ajv = new Ajv2020({ strict: false, allErrors: true, addUsedSchema: false });
  /** @type {Map<string, { validate: ((data: unknown) => boolean) & { errors?: any[] } | null }>} */
  const cache = new Map();
  return {
    /**
     * @param {string} schemaHash
     * @param {object} schema
     */
    get(schemaHash, schema) {
      const hit = cache.get(schemaHash);
      if (hit) {
        cache.delete(schemaHash);
        cache.set(schemaHash, hit);
        return hit;
      }
      let entry;
      try {
        entry = { validate: /** @type {any} */ (ajv.compile(schema)) };
      } catch {
        entry = { validate: null };
      }
      cache.set(schemaHash, entry);
      if (cache.size > VALIDATOR_CACHE_MAX) cache.delete(cache.keys().next().value);
      return entry;
    },
  };
}

/**
 * Maps a failed downstream call to a tool error and an audit outcome.
 * @param {unknown} err
 * @param {{ callerAborted: boolean, timedOut: boolean, timeoutMs: number }} context
 */
export function translateFailure(err, { callerAborted, timedOut, timeoutMs }) {
  if (callerAborted) {
    return { outcome: /** @type {const} */ ('error'), errorClass: 'cancelled', result: toolError('downstream_error', 'the call was cancelled') };
  }
  if (timedOut || (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout)) {
    return {
      outcome: /** @type {const} */ ('timeout'),
      errorClass: 'timeout',
      result: toolError('timeout', `the downstream call did not finish within ${timeoutMs} ms`),
    };
  }
  if (err instanceof DownstreamUnavailableError) {
    return {
      outcome: /** @type {const} */ ('error'),
      errorClass: 'unavailable',
      result: toolError('unavailable', 'the capability is unavailable right now'),
    };
  }
  if (err instanceof ProtocolError || typeof (/** @type {any} */ (err)?.code) === 'number') {
    const code = Number((/** @type {any} */ (err)).code);
    return {
      outcome: /** @type {const} */ ('error'),
      errorClass: 'downstream_error',
      result: toolError('downstream_error', `the downstream server returned protocol error ${code}`),
    };
  }
  return {
    outcome: /** @type {const} */ ('error'),
    errorClass: 'downstream_error',
    result: toolError('downstream_error', 'the downstream call failed'),
  };
}

/**
 * @typedef {object} InvokeInput
 * @property {import('./auth/index.js').GatewayUser | null} user
 * @property {string} capabilityId
 * @property {Record<string, unknown> | undefined} arguments
 * @property {AbortSignal} [signal]  The client's cancellation, from the request context.
 * @property {(progress: { progress: number, total?: number, message?: string }) => void} [onprogress]
 * @property {string} [account]  The account id the caller picked (user mode and requiresAccount items).
 * @property {{ pending: string, capability: string } | undefined} [handoffState]  The verified requestState of a retry.
 */

/**
 * What `invoke` resolves with: a CallToolResult, or one of two account outcomes that the tool layer turns
 * into the answer each client type gets (src/accounts/responses.js). `handoff` carries a connect link;
 * `selectAccount` lists the user's usable accounts for the provider.
 * @typedef {import('@modelcontextprotocol/server').CallToolResult
 *   | { handoff: { pendingId: string, url: string, expiresAt: Date, providerId: string, reconnect: boolean, capabilityId: string } }
 *   | { selectAccount: { provider: string, accounts: { id: string, label: string }[] } }} InvokeResult
 */

/**
 * @param {{
 *   catalogue: import('./catalogue/index.js').Catalogue,
 *   manager?: ReturnType<typeof import('./downstream/manager.js').createDownstreamManager>,
 *   config: Readonly<import('./config.js').GatewayConfig>,
 *   limiter: ReturnType<typeof import('./limits.js').createUserLimiter>,
 *   logger?: { info: Function, warn: Function, error: Function, debug?: Function },
 *   now?: () => number,
 *   auditStore?: { insert(event: object): Promise<void> },
 *   connections?: ReturnType<typeof import('./accounts/service.js').createConnectedAccounts> | null,
 *   handoff?: ReturnType<typeof import('./accounts/handoff.js').createHandoff> | null,
 * }} deps
 */
export function createInvoker({
  catalogue, manager, config, limiter, logger = pino({ level: 'silent' }), now = () => Date.now(), auditStore,
  connections = null, handoff = null,
}) {
  /** @type {Map<string, import('./config.js').ServerLimits>} */
  const limitsByServer = new Map(config.servers.map((server) => [server.id, server.limits]));
  const serversById = new Map(config.servers.map((server) => [server.id, server]));
  const validators = createValidatorCache();

  /**
   * One audit event: a stdout line always, and a database row when a store is configured. Storage
   * errors are logged by class and never fail the call.
   * @param {Parameters<typeof auditInvoke>[1]} event
   */
  function emit(event) {
    auditInvoke(logger, event);
    if (auditStore) {
      const row = { ...event, sub: event.sub === ANONYMOUS_KEY ? null : event.sub };
      auditStore.insert(row).catch(() => logger.error({ errorClass: 'audit_write' }, 'audit row not stored'));
    }
  }

  /**
   * Picks the account an invoke uses for a provider. In order: the account the caller named (it must be the
   * user's, for this provider; otherwise `not_found`); the account a retry's requestState points at, once it
   * is connected; the only usable account, or the default one; several usable accounts without a default
   * (`select`); no usable account (`handoff`, with `reconnect` when an account exists but needs it).
   * @param {{ user: import('./auth/index.js').GatewayUser, provider: string, requested: string | undefined,
   *   handoffState: InvokeInput['handoffState'], capabilityId: string }} input
   * @returns {Promise<
   *   { kind: 'use', account: { id: string, label: string } }
   *   | { kind: 'handoff', reconnect: boolean }
   *   | { kind: 'select', accounts: { id: string, label: string }[] }
   *   | { kind: 'not_found' }>}
   */
  async function chooseAccount({ user, provider, requested, handoffState, capabilityId }) {
    const rows = await connections.listForUser(user.sub);
    const mine = aiVisibleAccounts(rows).filter((row) => row.providerId === provider);
    if (requested !== undefined) {
      const row = mine.find((candidate) => candidate.id === requested);
      if (!row) return { kind: 'not_found' };
      return row.state === 'active' ? { kind: 'use', account: row } : { kind: 'handoff', reconnect: true };
    }
    if (handoffState && handoffState.capability === capabilityId && handoff) {
      const produced = await handoff.producedAccount(handoffState.pending, user.sub, provider);
      const row = produced ? mine.find((candidate) => candidate.id === produced && candidate.state === 'active') : undefined;
      if (row) return { kind: 'use', account: row };
    }
    const usable = mine.filter((row) => row.state === 'active');
    if (usable.length === 0) return { kind: 'handoff', reconnect: mine.length > 0 };
    const chosen = usable.find((row) => row.isDefault) ?? (usable.length === 1 ? usable[0] : null);
    if (chosen) return { kind: 'use', account: chosen };
    return { kind: 'select', accounts: usable.map((row) => ({ id: row.id, label: row.label })) };
  }

  /**
   * Issues (or re-issues, for a retry) the connect link for the user and provider.
   * @param {{ user: import('./auth/index.js').GatewayUser, server: string, provider: string, capabilityId: string,
   *   reconnect: boolean, handoffState: InvokeInput['handoffState'] }} input
   */
  async function handoffOutcome({ user, server, provider, capabilityId, reconnect, handoffState }) {
    const link = await handoff.start({
      sub: user.sub,
      providerId: provider,
      reconnect,
      reuse: handoffState && handoffState.capability === capabilityId ? handoffState.pending : null,
    });
    return { outcome: /** @type {const} */ ('handoff'), server, result: { handoff: { ...link, capabilityId } } };
  }

  /**
   * Runs one invocation after the rate limit has been passed.
   * @param {InvokeInput} input
   */
  async function perform({ user, capabilityId, arguments: args, signal, onprogress, account, handoffState }) {
    // Permission is checked again here: discovery is never trusted to have run for this call.
    if (!catalogue.canUse(user, capabilityId)) {
      return { outcome: /** @type {const} */ ('denied'), server: null, result: notFound() };
    }
    const capability = catalogue.describe(user, capabilityId);
    if (!capability) {
      return { outcome: /** @type {const} */ ('denied'), server: null, result: notFound() };
    }
    const server = capability.serverId;
    // A server that is down hides its capabilities, whether or not they need an account.
    if (!catalogue.isServerAvailable(server)) {
      return { outcome: /** @type {const} */ ('denied'), server: null, result: notFound() };
    }
    const serverConfig = catalogue.getServer?.(server) ?? serversById.get(server);
    const provider = accountProviderOf(serverConfig ?? { auth: { mode: 'none' } }, capability.requiresAccount);
    const isProvider = capability.source === 'provider';

    const entry = validators.get(capability.schemaHash, capability.inputSchema);
    if (!entry.validate) {
      return {
        outcome: /** @type {const} */ ('error'),
        server,
        errorClass: 'invalid_schema',
        result: toolError('invalid_schema', 'the input schema of this capability cannot be compiled'),
      };
    }
    const input = args ?? {};
    if (!entry.validate(input)) {
      return {
        outcome: /** @type {const} */ ('invalid'),
        server,
        errorClass: 'invalid_arguments',
        result: toolError('invalid_arguments', `arguments do not match the input schema: ${summariseIssues(entry.validate.errors)}`),
      };
    }

    const limits = serverConfig?.limits ?? limitsByServer.get(server);
    const timeoutMs = limits?.timeoutMs ?? 30000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      if (!manager) throw new DownstreamUnavailableError(server);
      let raw;
      if (provider !== null) {
        // Without a signed-in gateway user there is no account to find, and no way to hand off.
        if (user === null || connections === null || !connections.hasProvider(provider)) {
          return { outcome: /** @type {const} */ ('error'), server, errorClass: 'unavailable', result: accountUnavailable() };
        }
        const choice = await chooseAccount({ user, provider, requested: account, handoffState, capabilityId });
        if (choice.kind === 'not_found') {
          return {
            outcome: /** @type {const} */ ('denied'),
            server,
            errorClass: 'not_found',
            result: toolError('not_found', 'no connected account of that id can be used for this capability'),
          };
        }
        if (choice.kind === 'select') {
          return { outcome: /** @type {const} */ ('select_account'), server, result: { selectAccount: { provider, accounts: choice.accounts } } };
        }
        if (choice.kind === 'handoff') {
          return handoffOutcome({ user, server, provider, capabilityId, reconnect: choice.reconnect, handoffState });
        }
        const chosen = choice.account;
        /** @param {unknown} err */
        const accountFailure = (err) => {
          const code = /** @type {any} */ (err)?.code;
          if (err instanceof AccountError && ['reauthorization_required', 'suspended', 'not_found'].includes(code)) {
            return handoffOutcome({ user, server, provider, capabilityId, reconnect: true, handoffState });
          }
          return { outcome: /** @type {const} */ ('error'), server, errorClass: 'unavailable', result: toolError('unavailable', 'the account could not be used right now') };
        };
        let token;
        try {
          token = await connections.getAccessToken(chosen.id, user.sub);
        } catch (err) {
          if (err instanceof AccountError) return accountFailure(err);
          throw err;
        }
        try {
          raw = await manager.callAsUser(server, {
            kind: isProvider ? 'provider' : 'tool',
            name: capability.toolName,
            args: input,
            token,
            refresh: (rejected) => connections.refreshAfterRejection(chosen.id, user.sub, rejected),
            signal: combined,
            onprogress,
          });
        } catch (err) {
          if (err instanceof AccountError) return accountFailure(err);
          throw err;
        }
      } else if (isProvider) {
        // A provider item goes through the server's cp_invoke; a plain tool is called by its name.
        raw = await manager.invokeProvider(server, capability.toolName, input, { signal: combined, onprogress });
      } else {
        raw = await manager.callTool(server, capability.toolName, input, { signal: combined, onprogress });
      }
      const providerCode = isProvider && raw.isError === true ? raw.structuredContent?.error : undefined;
      if (typeof providerCode === 'string') {
        // The provider's own failure: its code mapped to the gateway's code, its message cleaned.
        const code = mapProviderErrorCode(providerCode);
        const message = clean(typeof raw.structuredContent.message === 'string' ? raw.structuredContent.message : '', 200)
          || `the capability failed with ${code}`;
        return { outcome: /** @type {const} */ ('tool_error'), server, errorClass: code, result: toolError(code, message) };
      }
      const result = capResult(raw, limits?.maxResultBytes ?? 262144);
      /** @type {'ok' | 'tool_error'} */
      const outcome = raw.isError === true ? 'tool_error' : 'ok';
      return { outcome, server, result };
    } catch (err) {
      const failure = translateFailure(err, {
        callerAborted: signal?.aborted === true,
        timedOut: timeout.aborted,
        timeoutMs,
      });
      if (failure.outcome !== 'timeout') {
        logger.warn({ serverId: server, errorClass: failure.errorClass }, 'downstream invocation failed');
      }
      return { outcome: failure.outcome, server, errorClass: failure.errorClass, result: failure.result };
    }
  }

  return {
    /**
     * Handles one invoke_capability call. Always resolves; never throws for a capability or downstream
     * failure. The result is a CallToolResult, or an account outcome (see InvokeResult).
     * @param {InvokeInput} input
     * @returns {Promise<InvokeResult>}
     */
    async invoke(input) {
      const started = now();
      const sub = input.user ? input.user.sub : ANONYMOUS_KEY;
      const capability = input.capabilityId;
      const slot = limiter.acquire(sub);
      if (slot.ok === false) {
        const message = slot.reason === 'concurrency'
          ? 'too many calls in progress for this user; wait for them to finish'
          : 'too many calls this minute for this user; try again shortly';
        emit({ sub, capability, server: null, outcome: 'rate_limited', durationMs: now() - started, errorClass: 'rate_limited' });
        return toolError('rate_limited', message);
      }
      try {
        const done = await perform(input);
        emit({
          sub,
          capability,
          server: done.server,
          outcome: done.outcome,
          durationMs: now() - started,
          ...(done.errorClass !== undefined ? { errorClass: done.errorClass } : {}),
        });
        return done.result;
      } catch (err) {
        // perform() catches downstream failures; anything else is a gateway bug, logged by class only.
        logger.error({ errorClass: 'internal', err: /** @type {any} */ (err)?.name ?? 'Error' }, 'invoke failed');
        emit({ sub, capability, server: null, outcome: 'error', durationMs: now() - started, errorClass: 'internal' });
        return toolError('downstream_error', 'the call failed');
      } finally {
        slot.release();
      }
    },
  };
}

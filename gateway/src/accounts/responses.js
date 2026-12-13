// The answers the gateway gives when a capability needs an account the user does not have, or has several of
// (docs/mcp-gateway-plan.md section 8). The client type decides the shape. Verified against SDK 2.5.0
// (see gateway/README.md, "Hand-off"):
// - 'input': a 2026-07-28 client that declared URL elicitation gets an InputRequiredResult with an
//   `elicitUrl` request. The SDK fulfils it through the client's elicitation handler and retries the call with
//   inputResponses and the echoed requestState.
// - 'url': a 2025-11-25 client gets the -32042 error (UrlElicitationRequiredError). Only sent when the operator
//   sets GATEWAY_LEGACY_URL_ELICITATION=true: a stateless 2025 request cannot show whether the client declared
//   URL elicitation, and the SDK's legacy shim cannot serve a request from a stateless connection.
// - 'plain': every other client gets an ordinary result (isError false) with status connect_account and the link.
import { CLIENT_CAPABILITIES_META_KEY, inputRequired, UrlElicitationRequiredError } from '@modelcontextprotocol/server';

/**
 * How this request's client takes a hand-off.
 * @param {{ envelope?: Record<string, any>, requestState?: unknown }} mcpReq
 * @param {{ legacyUrlElicitation: boolean }} options
 * @returns {'input' | 'url' | 'plain'}
 */
export function deliveryOf(mcpReq, { legacyUrlElicitation }) {
  if (mcpReq.envelope !== undefined) {
    // A 2026-07-28 request carries the client's capabilities in every request's envelope.
    const declared = mcpReq.envelope[CLIENT_CAPABILITIES_META_KEY];
    return declared?.elicitation?.url !== undefined ? 'input' : 'plain';
  }
  return legacyUrlElicitation ? 'url' : 'plain';
}

/**
 * The answer for a connect link. Holds no token; the requestState (for 'input') holds the pending connection
 * id and the capability id only, signed by the codec.
 * @param {{ pendingId: string, url: string, expiresAt: Date, providerId: string, reconnect: boolean }} link
 * @param {{ delivery: 'input' | 'url' | 'plain', capabilityId: string, codec: { mint(payload: object): Promise<string> } | null }} options
 */
export async function handoffAnswer(link, { delivery, capabilityId, codec }) {
  const message = `Connect the ${link.providerId} account to use this capability: ${link.url}`;
  const expiresAt = link.expiresAt.toISOString();
  if (delivery === 'url') {
    throw new UrlElicitationRequiredError([{ mode: 'url', elicitationId: link.pendingId, url: link.url, message }]);
  }
  if (delivery === 'input') {
    const requestState = codec ? await codec.mint({ pending: link.pendingId, capability: capabilityId }) : undefined;
    return inputRequired({
      inputRequests: { connect: inputRequired.elicitUrl({ message, url: link.url }) },
      ...(requestState !== undefined ? { requestState } : {}),
    });
  }
  return {
    isError: false,
    content: [{
      type: /** @type {const} */ ('text'),
      text: `${message}. The link expires at ${expiresAt}. Open it, connect the account, then call this capability again.`,
    }],
    structuredContent: {
      status: 'connect_account',
      provider: link.providerId,
      url: link.url,
      expiresAt,
      reconnect: link.reconnect,
    },
  };
}

/**
 * The answer when the user has several usable accounts for the provider and none is the default. `direct`
 * is true for direct-mode tools, which have no account argument: they point at the default setting instead.
 * @param {{ provider: string, accounts: { id: string, label: string }[] }} choice
 * @param {{ direct: boolean }} options
 */
export function selectAnswer({ provider, accounts }, { direct }) {
  const list = accounts.map((account) => `${account.id} (${account.label})`).join(', ');
  const hint = direct
    ? 'Make one of them the default on the gateway account page, then call this again.'
    : 'Call again with the account argument set to one of these ids.';
  return {
    isError: false,
    content: [{ type: 'text', text: `Several ${provider} accounts are connected: ${list}. ${hint}` }],
    structuredContent: { status: 'select_account', provider, accounts },
  };
}

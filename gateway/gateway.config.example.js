// Copy to gateway.config.js (or point GATEWAY_CONFIG at your own file).
// Secrets are never written here: auth refers to environment variables by name.
export default {
  // 'generic' (default) or 'direct'; a server's own exposeTools overrides it.
  exposeTools: 'generic',
  servers: [
    {
      id: 'example-docs',
      title: 'Example docs',
      description: 'Placeholder downstream MCP server.',
      enabled: true,
      transport: { type: 'http', url: 'https://mcp.example.com/mcp' },
      groups: [],
      auth: { mode: 'none' },
      tools: { allow: [], deny: [], groups: {} },
      policy: { readOnly: true, allowDestructive: false },
      limits: { timeoutMs: 30000, maxResultBytes: 262144 },
      capabilityProvider: false,
      trustUpdates: false,
      requireApproval: true,
    },
  ],
  // Connected accounts: a gateway user connects their own account at a provider, and a server with
  // auth mode "user" uses it (phase 9). Needs DATABASE_URL, the browser login and GATEWAY_TOKEN_KEYS.
  // Empty means no connected accounts. README "Connected accounts" describes every field.
  providers: [
    // Discovery: endpoints come from the issuer's metadata (OIDC or RFC 8414).
    {
      id: 'example-idp',
      title: 'Example identity provider',
      issuer: 'https://idp.example.com',
      clientId: 'toolhub-gateway-connect',
      clientSecretEnv: 'EXAMPLE_IDP_CLIENT_SECRET',
      scopes: ['openid', 'email', 'profile', 'offline_access'],
      resource: 'https://downstream.example.com/mcp',
      usePkce: true,
    },
  ],
};

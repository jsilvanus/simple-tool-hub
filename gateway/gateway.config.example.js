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
};

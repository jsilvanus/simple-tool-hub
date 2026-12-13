import { validateConfig } from '../src/config.js';

/** A minimal valid server entry; tests spread and override it. */
export const baseServer = {
  id: 'docs',
  title: 'Docs',
  transport: { type: 'http', url: 'https://mcp.example.com/mcp' },
};

export function rawConfig(server = {}) {
  return { servers: [{ ...baseServer, ...server }] };
}

/** Start the app on an ephemeral port. Returns the base URL and a close function. */
export async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise((resolve) => server.close(resolve)) };
}

export { validateConfig };

-- Pending connections for the hand-off (docs/mcp-gateway-plan.md, phase 9). One row per connect link the
-- gateway hands to an AI client. Single use (used_at, set when the link's confirm step is posted), 10 minutes
-- (expires_at). account_id is set when the connection the link started completes. No token or secret is
-- stored here: the row holds only the user, the provider, and the account it produced.
-- Personal data here: user_sub, the subject of the MCP caller. It is not a foreign key to users: a caller may
-- never have signed in to the browser, and the link is what leads there. Rows expire within 10 minutes and the
-- retention job deletes them, so nothing relies on a cascade. See gateway/README.md "Data held".

CREATE TABLE pending_connections (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_sub    text NOT NULL,
  provider_id text NOT NULL CHECK (provider_id ~ '^[a-z0-9-]+$'),
  account_id  uuid REFERENCES connected_accounts (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);
CREATE INDEX pending_connections_expires_idx ON pending_connections (expires_at);

-- The OAuth round trip that a pending connection started remembers which pending connection it serves.
ALTER TABLE oauth_states
  ADD COLUMN pending_id uuid REFERENCES pending_connections (id) ON DELETE SET NULL;

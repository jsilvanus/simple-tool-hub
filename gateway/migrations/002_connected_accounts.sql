-- Connected accounts and pending connections (docs/mcp-gateway-plan.md, phase 8).
-- Tokens are stored only as AES-256-GCM ciphertext (src/accounts/crypto.js); the blob carries its own key
-- id, and token_kid mirrors it so `gateway-admin rekey` can find rows under an old key.
-- Personal data here: user_sub (a foreign key to users), provider_subject and account_label (the
-- provider's email or subject, for display). See gateway/README.md "Data held".

CREATE TABLE connected_accounts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_sub         text NOT NULL REFERENCES users (sub) ON DELETE CASCADE,
  provider_id      text NOT NULL CHECK (provider_id ~ '^[a-z0-9-]+$'),
  account_label    text NOT NULL DEFAULT '',
  provider_subject text NOT NULL,
  is_default       boolean NOT NULL DEFAULT false,
  state            text NOT NULL DEFAULT 'active'
                     CHECK (state IN ('active', 'reauthorization_required', 'suspended')),
  token_ciphertext bytea NOT NULL,
  token_kid        text NOT NULL,
  token_expires_at timestamptz,
  scopes           text[] NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_sub, provider_id, provider_subject)
);
CREATE INDEX connected_accounts_user_idx ON connected_accounts (user_sub);
CREATE INDEX connected_accounts_kid_idx ON connected_accounts (token_kid);
-- At most one default account per user and provider.
CREATE UNIQUE INDEX connected_accounts_one_default_idx ON connected_accounts (user_sub, provider_id) WHERE is_default;

-- One row per started connection. Single use (used_at), 10 minutes (expires_at). The code verifier is
-- encrypted with the same key ring; the nonce is random and not secret.
CREATE TABLE oauth_states (
  state              text PRIMARY KEY CHECK (length(state) BETWEEN 16 AND 256),
  user_sub           text NOT NULL REFERENCES users (sub) ON DELETE CASCADE,
  browser_session_id text NOT NULL,
  provider_id        text NOT NULL CHECK (provider_id ~ '^[a-z0-9-]+$'),
  code_verifier      bytea,
  nonce              text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  used_at            timestamptz
);
CREATE INDEX oauth_states_expires_idx ON oauth_states (expires_at);

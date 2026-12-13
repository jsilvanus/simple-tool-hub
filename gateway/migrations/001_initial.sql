-- Initial schema for the gateway database (docs/mcp-gateway-plan.md, phase 7).
-- Holds no arguments, results, tokens or cookies. Personal data here: users.email, and the sub values
-- in audit_events and browser_sessions. See gateway/README.md "Data held".

CREATE TABLE capability_pins (
  capability_id text PRIMARY KEY CHECK (capability_id ~ '^[a-z0-9_.-]{1,128}$'),
  server_id     text NOT NULL,
  approved_hash text,
  state         text NOT NULL CHECK (state IN ('approved', 'pending')),
  first_seen    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((state = 'approved') = (approved_hash IS NOT NULL))
);
CREATE INDEX capability_pins_server_idx ON capability_pins (server_id);

CREATE TABLE users (
  sub          text PRIMARY KEY,
  email        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  state        text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled'))
);

CREATE TABLE browser_sessions (
  sid        text PRIMARY KEY,
  sub        text NOT NULL REFERENCES users (sub) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX browser_sessions_sub_idx ON browser_sessions (sub);
CREATE INDEX browser_sessions_expires_idx ON browser_sessions (expires_at);

CREATE TABLE audit_events (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  sub         text,
  capability  text,
  server      text,
  account_id  text,
  outcome     text NOT NULL,
  duration_ms integer,
  error_class text
);
CREATE INDEX audit_events_at_idx ON audit_events (at);

CREATE TABLE logout_jti (
  jti        text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE INDEX logout_jti_expires_idx ON logout_jti (expires_at);

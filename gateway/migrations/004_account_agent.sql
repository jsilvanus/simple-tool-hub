-- Agent accounts (Tunnus, account_type = 'agent'). An account connected as an agent is marked here, so the AI
-- sees it and not the person's own connection to the same service (see src/accounts/readiness.js).
-- Only a boolean: no claim value, no subject, no name is stored by this change.

ALTER TABLE connected_accounts
  ADD COLUMN is_agent boolean NOT NULL DEFAULT false;

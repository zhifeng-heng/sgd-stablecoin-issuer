-- Partner API: partners (customers with API keys and several wallets), mint intents, approvals by
-- named people or by a written policy rule, redemptions held for approval, request log, idempotency,
-- signed webhooks to partners, and staff sessions.

/* ───────────── Events: which partner an event belongs to (for the partner event stream) ───────────── */

ALTER TABLE events ADD COLUMN partner_id text;
CREATE INDEX events_partner ON events (partner_id, seq);

/* ───────────── Partners and their wallets ───────────── */

ALTER TABLE customers ADD COLUMN limits jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE customers ADD COLUMN created_via text NOT NULL DEFAULT 'showroom' CHECK (created_via IN ('showroom', 'admin'));
-- A partner created by an admin may have no wallet yet.
ALTER TABLE customers ALTER COLUMN wallet_address DROP NOT NULL;
-- Wallet uniqueness moves to customer_wallets, where every wallet of a customer lives.
DROP INDEX customers_wallet_unique;

CREATE TABLE customer_wallets (
  seq         bigserial PRIMARY KEY,
  customer_id text NOT NULL REFERENCES customers (id),
  address     text NOT NULL, -- checksummed
  label       text,
  status      text NOT NULL CHECK (status IN ('screening', 'active', 'blocked')),
  screening   jsonb,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- One live registration per address across all customers. Blocked records are kept and do not reserve it.
CREATE UNIQUE INDEX customer_wallets_live ON customer_wallets (lower(address)) WHERE status <> 'blocked';
CREATE INDEX customer_wallets_customer ON customer_wallets (customer_id, seq);

INSERT INTO customer_wallets (customer_id, address, status, screening, created_at)
  SELECT id, wallet_address, status, screening, created_at FROM customers WHERE wallet_address IS NOT NULL ORDER BY created_at;

CREATE TABLE api_keys (
  id          text PRIMARY KEY,
  customer_id text NOT NULL REFERENCES customers (id),
  prefix      text NOT NULL,
  key_hash    text NOT NULL UNIQUE, -- sha256 of the key; the key itself is shown once and never stored
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at  timestamptz
);
CREATE INDEX api_keys_customer ON api_keys (customer_id);

/* ───────────── Mint intents ───────────── */

ALTER TABLE mint_requests DROP CONSTRAINT mint_requests_status_check;
ALTER TABLE mint_requests ADD CONSTRAINT mint_requests_status_check CHECK (status IN
  ('awaiting_funds', 'expired', 'funds_received', 'awaiting_approval', 'approved', 'attesting', 'minting', 'completed', 'rejected', 'failed'));
ALTER TABLE mint_requests ALTER COLUMN bank_txn_id DROP NOT NULL;
ALTER TABLE mint_requests ADD COLUMN requested_amount_cents bigint CHECK (requested_amount_cents > 0);
ALTER TABLE mint_requests ADD COLUMN wallet_address text;
UPDATE mint_requests m SET wallet_address = c.wallet_address FROM customers c WHERE c.id = m.customer_id;
ALTER TABLE mint_requests ALTER COLUMN wallet_address SET NOT NULL;
ALTER TABLE mint_requests ADD COLUMN reference text UNIQUE;
ALTER TABLE mint_requests ADD COLUMN expires_at timestamptz;
ALTER TABLE mint_requests ADD COLUMN approval_mode text CHECK (approval_mode IN ('policy', 'officers'));
ALTER TABLE mint_requests ADD COLUMN funds_received_at timestamptz;
ALTER TABLE mint_requests ADD COLUMN funds_txn_at timestamptz;
ALTER TABLE mint_requests ADD COLUMN funds_from_account_id text;
ALTER TABLE mint_requests ADD COLUMN expired_at timestamptz;
ALTER TABLE mint_requests ADD COLUMN created_via text NOT NULL DEFAULT 'deposit' CHECK (created_via IN ('deposit', 'api'));
UPDATE mint_requests SET funds_received_at = created_at;
-- The expiry job looks for these.
CREATE INDEX mint_requests_awaiting_funds ON mint_requests (expires_at) WHERE status = 'awaiting_funds';
CREATE INDEX mint_requests_customer ON mint_requests (customer_id, seq);

-- Approvals are keyed by who approved (a staff user, a presenter token, or the policy rule), so the
-- same person can never count twice even when they hold both officer roles.
ALTER TABLE mint_approvals ADD COLUMN actor_id text;
ALTER TABLE mint_approvals ADD COLUMN approver_label text;
UPDATE mint_approvals SET actor_id = 'presenter:' || approver_id, approver_label = approver_id;
ALTER TABLE mint_approvals ALTER COLUMN actor_id SET NOT NULL;
ALTER TABLE mint_approvals ALTER COLUMN approver_label SET NOT NULL;
ALTER TABLE mint_approvals DROP CONSTRAINT mint_approvals_pkey;
ALTER TABLE mint_approvals ADD PRIMARY KEY (mint_request_id, actor_id);

/* ───────────── Redemptions: coins held first, then approval ───────────── */

ALTER TABLE redemptions DROP CONSTRAINT redemptions_status_check;
ALTER TABLE redemptions ADD CONSTRAINT redemptions_status_check CHECK (status IN
  ('requested', 'tokens_received', 'awaiting_approval', 'approved', 'rejected', 'burned', 'paid_out', 'completed', 'failed'));
ALTER TABLE redemptions ADD COLUMN wallet_address text;
ALTER TABLE redemptions ADD COLUMN payout_account_id text;
UPDATE redemptions r SET wallet_address = c.wallet_address, payout_account_id = c.bank_account_id FROM customers c WHERE c.id = r.customer_id;
ALTER TABLE redemptions ALTER COLUMN wallet_address SET NOT NULL;
ALTER TABLE redemptions ALTER COLUMN payout_account_id SET NOT NULL;
ALTER TABLE redemptions ADD COLUMN required_approvals integer NOT NULL DEFAULT 0 CHECK (required_approvals IN (0, 1));
ALTER TABLE redemptions ADD COLUMN checks jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE redemptions ADD COLUMN pending_return jsonb;
ALTER TABLE redemptions ADD COLUMN return_tx_hash text;
ALTER TABLE redemptions ADD COLUMN return_block_number bigint;
ALTER TABLE redemptions ADD COLUMN tokens_received_at timestamptz;
ALTER TABLE redemptions ADD COLUMN created_via text NOT NULL DEFAULT 'showroom' CHECK (created_via IN ('showroom', 'api'));
CREATE INDEX redemptions_customer ON redemptions (customer_id, seq);

CREATE TABLE redemption_approvals (
  redemption_id  text NOT NULL REFERENCES redemptions (id),
  actor_id       text NOT NULL,
  approver_id    text NOT NULL,
  approver_label text NOT NULL,
  at             timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (redemption_id, actor_id)
);

-- Coins collected from a wallet and held by the minter address until they are burned or returned.
INSERT INTO ledger_accounts (code, name, type) VALUES
  ('2050', 'Tokens held for redemption (collected, not yet burned)', 'liability');

/* ───────────── Deposits that are sent back ───────────── */

ALTER TABLE unmatched_deposits ADD COLUMN flow_id text;
ALTER TABLE unmatched_deposits ADD COLUMN customer_id text;

/* ───────────── Partner API: idempotency and request log ───────────── */

CREATE TABLE idempotency_keys (
  customer_id  text NOT NULL REFERENCES customers (id),
  key          text NOT NULL,
  request_hash text NOT NULL,
  method       text NOT NULL,
  path         text NOT NULL,
  status_code  integer, -- null while the first request is still being handled
  response     jsonb,
  flow_id      text,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE api_requests (
  seq             bigserial UNIQUE,
  id              text PRIMARY KEY,
  at              timestamptz NOT NULL,
  customer_id     text NOT NULL,
  method          text NOT NULL,
  path            text NOT NULL,
  status_code     integer NOT NULL,
  duration_ms     integer NOT NULL,
  idempotency_key text,
  body            jsonb,
  flow_id         text,
  error_code      text
);
CREATE INDEX api_requests_customer ON api_requests (customer_id, seq);
CREATE INDEX api_requests_flow ON api_requests (flow_id, seq);

/* ───────────── Signed webhooks to partners (persisted outbox) ───────────── */

CREATE TABLE webhook_endpoints (
  seq         bigserial UNIQUE,
  id          text PRIMARY KEY,
  customer_id text NOT NULL REFERENCES customers (id),
  url         text NOT NULL,
  -- Needed in clear to sign every delivery. Shown to the partner once.
  secret      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  deleted_at  timestamptz
);
CREATE INDEX webhook_endpoints_customer ON webhook_endpoints (customer_id) WHERE deleted_at IS NULL;

CREATE TABLE webhook_deliveries (
  seq             bigserial UNIQUE,
  id              text PRIMARY KEY,
  endpoint_id     text NOT NULL REFERENCES webhook_endpoints (id),
  customer_id     text NOT NULL,
  event_id        text NOT NULL, -- WebhookPayload.id, the same for every endpoint
  event_type      text NOT NULL,
  flow_id         text,
  payload         text NOT NULL, -- exact bytes that are signed and sent
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz, -- null once delivered or given up
  last_attempt_at timestamptz,
  last_status     integer,
  last_error      text,
  delivered_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at) WHERE next_attempt_at IS NOT NULL;
CREATE INDEX webhook_deliveries_customer ON webhook_deliveries (customer_id, seq);
CREATE INDEX webhook_deliveries_flow ON webhook_deliveries (flow_id, seq);

/* ───────────── Staff sessions ───────────── */

CREATE TABLE staff_sessions (
  token_hash text PRIMARY KEY, -- sha256 of the bearer token
  user_id    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

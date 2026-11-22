-- Sandbox reserve bank: accounts, double-entry movements, virtual accounts, webhook outbox.

CREATE TABLE accounts (
  id             text PRIMARY KEY,
  owner_name     text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('customer', 'trust', 'external')),
  secret_hash    text,
  allow_negative boolean NOT NULL DEFAULT false,
  balance_cents  bigint NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- No overdraft, enforced by the database itself. Only the external-world account may go negative.
  CONSTRAINT no_overdraft CHECK (allow_negative OR balance_cents >= 0)
);

CREATE TABLE virtual_accounts (
  number                 text PRIMARY KEY,
  beneficiary_account_id text NOT NULL REFERENCES accounts (id),
  reference              text NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now()
);

-- Every transaction is one movement: a debit on `from_account_id` and an equal credit on
-- `to_account_id`, applied to both balances in the same database transaction.
CREATE TABLE transactions (
  seq                    bigserial UNIQUE,
  id                     text PRIMARY KEY,
  at                     timestamptz NOT NULL DEFAULT now(),
  from_account_id        text NOT NULL REFERENCES accounts (id),
  to_account_id          text NOT NULL REFERENCES accounts (id),
  amount_cents           bigint NOT NULL CHECK (amount_cents > 0),
  reference              text NOT NULL,
  virtual_account_number text REFERENCES virtual_accounts (number),
  kind                   text NOT NULL CHECK (kind IN ('sandbox_fund', 'transfer', 'payout')),
  idempotency_key        text,
  request_hash           text,
  CONSTRAINT different_accounts CHECK (from_account_id <> to_account_id)
);

CREATE UNIQUE INDEX transactions_idempotency ON transactions (from_account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX transactions_from ON transactions (from_account_id, seq);
CREATE INDEX transactions_to ON transactions (to_account_id, seq);

CREATE TABLE webhook_subscriptions (
  account_id text PRIMARY KEY REFERENCES accounts (id),
  url        text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Written in the same database transaction as the credit it reports, delivered afterwards.
CREATE TABLE webhook_outbox (
  seq             bigserial UNIQUE,
  id              text PRIMARY KEY,
  account_id      text NOT NULL REFERENCES accounts (id),
  txn_id          text NOT NULL REFERENCES transactions (id),
  url             text NOT NULL,
  payload         text NOT NULL,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz,
  last_status     integer,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX webhook_outbox_due ON webhook_outbox (next_attempt_at) WHERE delivered_at IS NULL;

INSERT INTO accounts (id, owner_name, kind, allow_negative)
VALUES ('external-world', 'External world (source of sandbox test money)', 'external', true);

-- Issuer core schema. Money is always bigint cents; token amounts are derived (1 cent = 10,000 base units).

CREATE TABLE meta (
  key   text PRIMARY KEY,
  value jsonb NOT NULL
);

CREATE FUNCTION forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

/* ───────────── Events: the live feed and the audit log are the same table ───────────── */

CREATE TABLE events (
  seq     bigserial PRIMARY KEY,
  at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  type    text NOT NULL,
  flow_id text,
  data    jsonb NOT NULL
);
CREATE INDEX events_flow ON events (flow_id, seq);

CREATE TRIGGER events_append_only BEFORE UPDATE OR DELETE ON events
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER events_no_truncate BEFORE TRUNCATE ON events
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

/* ───────────── Customers ───────────── */

CREATE TABLE customers (
  id                     text PRIMARY KEY,
  legal_name             text NOT NULL,
  country                text NOT NULL,
  wallet_address         text NOT NULL,
  bank_account_id        text NOT NULL,
  virtual_account_number text UNIQUE,
  status                 text NOT NULL CHECK (status IN ('screening', 'active', 'blocked')),
  screening              jsonb,
  created_at             timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- One live customer per wallet. Blocked records are kept and do not reserve the address.
CREATE UNIQUE INDEX customers_wallet_unique ON customers (lower(wallet_address)) WHERE status <> 'blocked';

/* ───────────── Bank webhooks ───────────── */

CREATE TABLE bank_webhook_events (
  event_id    text PRIMARY KEY,
  bank_txn_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Money that reached the trust account without a virtual account we can match. Sent back to the sender.
CREATE TABLE unmatched_deposits (
  bank_txn_id            text PRIMARY KEY,
  amount_cents           bigint NOT NULL CHECK (amount_cents > 0),
  from_bank_account_id   text NOT NULL,
  virtual_account_number text,
  reason                 text NOT NULL,
  status                 text NOT NULL CHECK (status IN ('received', 'returned')),
  return_bank_txn_id     text,
  created_at             timestamptz NOT NULL DEFAULT clock_timestamp()
);

/* ───────────── Mint requests ───────────── */

CREATE TABLE mint_requests (
  seq                  bigserial UNIQUE,
  id                   text PRIMARY KEY,
  customer_id          text NOT NULL REFERENCES customers (id),
  amount_cents         bigint NOT NULL CHECK (amount_cents > 0),
  status               text NOT NULL CHECK (status IN
                         ('funds_received', 'awaiting_approval', 'approved', 'attesting', 'minting', 'completed', 'rejected', 'failed')),
  bank_txn_id          text NOT NULL UNIQUE,
  checks               jsonb NOT NULL DEFAULT '[]'::jsonb,
  required_approvals   integer NOT NULL DEFAULT 0,
  attestation_tx_hash  text,
  mint_tx_hash         text,
  mint_block_number    bigint,
  failure_reason       text,
  -- Internal: a rejection or failure that has been decided but whose refund is not finished yet.
  pending_refund       jsonb,
  refund_bank_txn_id   text,
  created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at         timestamptz
);

CREATE TABLE mint_approvals (
  mint_request_id text NOT NULL REFERENCES mint_requests (id),
  approver_id     text NOT NULL,
  at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The same approver can never count twice, whatever the application code does.
  PRIMARY KEY (mint_request_id, approver_id)
);

/* ───────────── Redemptions ───────────── */

CREATE TABLE redemptions (
  seq                 bigserial UNIQUE,
  id                  text PRIMARY KEY,
  customer_id         text NOT NULL REFERENCES customers (id),
  amount_cents        bigint NOT NULL CHECK (amount_cents > 0),
  status              text NOT NULL CHECK (status IN
                        ('requested', 'tokens_received', 'burned', 'paid_out', 'completed', 'failed')),
  permit              jsonb NOT NULL,
  permit_tx_hash      text,
  collect_tx_hash     text,
  collect_block_number bigint,
  burn_tx_hash        text,
  burn_block_number   bigint,
  bank_txn_id         text,
  attestation_tx_hash text,
  attestation_block_number bigint,
  failure_reason      text,
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at        timestamptz
);

/* ───────────── Double-entry ledger ───────────── */

CREATE TABLE ledger_accounts (
  code text PRIMARY KEY,
  name text NOT NULL,
  type text NOT NULL CHECK (type IN ('asset', 'liability'))
);

INSERT INTO ledger_accounts (code, name, type) VALUES
  ('1000', 'Reserve cash at bank', 'asset'),
  ('2000', 'Tokens outstanding', 'liability'),
  ('2100', 'Mint pending (cash received, tokens not yet minted)', 'liability'),
  ('2200', 'Redemption payable (tokens burned, cash not yet paid)', 'liability'),
  ('2900', 'Unallocated deposits (to be returned)', 'liability');

CREATE TABLE ledger_entries (
  seq             bigserial UNIQUE,
  id              text PRIMARY KEY,
  at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  flow_id         text,
  description     text NOT NULL,
  -- One real-world step is posted exactly once, even if the step is retried after a restart.
  idempotency_key text NOT NULL UNIQUE
);

CREATE TABLE ledger_lines (
  entry_id     text NOT NULL REFERENCES ledger_entries (id),
  line_no      integer NOT NULL,
  account_code text NOT NULL REFERENCES ledger_accounts (code),
  debit_cents  bigint NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
  credit_cents bigint NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  PRIMARY KEY (entry_id, line_no),
  -- A line is either a debit or a credit, never both and never empty.
  CONSTRAINT one_sided CHECK ((debit_cents > 0) <> (credit_cents > 0))
);
CREATE INDEX ledger_lines_account ON ledger_lines (account_code);

-- Debits must equal credits for every entry. Checked by the database at commit time.
CREATE FUNCTION ledger_entry_must_balance() RETURNS trigger AS $$
DECLARE
  entry text;
  debits bigint;
  credits bigint;
BEGIN
  IF TG_TABLE_NAME = 'ledger_entries' THEN
    entry := NEW.id;
  ELSE
    entry := NEW.entry_id;
  END IF;
  SELECT COALESCE(SUM(debit_cents), 0), COALESCE(SUM(credit_cents), 0)
    INTO debits, credits
    FROM ledger_lines WHERE entry_id = entry;
  IF debits = 0 OR debits <> credits THEN
    RAISE EXCEPTION 'ledger entry % does not balance: debits % credits %', entry, debits, credits;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_lines_balanced AFTER INSERT ON ledger_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_entry_must_balance();
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_entry_must_balance();

-- Posted entries are never edited: corrections are new entries.
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER ledger_lines_append_only BEFORE UPDATE OR DELETE ON ledger_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

/* ───────────── Reconciliations ───────────── */

CREATE TABLE reconciliations (
  seq        bigserial PRIMARY KEY,
  flow_id    text,
  checked_at timestamptz NOT NULL,
  status     text NOT NULL CHECK (status IN ('balanced', 'break')),
  data       jsonb NOT NULL
);

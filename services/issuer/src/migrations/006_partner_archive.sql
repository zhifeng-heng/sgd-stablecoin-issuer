-- Removing a partner. An issuer keeps its records, so nothing is deleted: a removed partner's API keys
-- stop working and it leaves the console's list, while its payments, ledger lines and events stay.
-- It can be restored; it then needs a new API key (rotate one) to get back in.

ALTER TABLE customers ADD COLUMN archived_at timestamptz;

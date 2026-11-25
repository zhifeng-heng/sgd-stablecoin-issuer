-- Where the chain watcher has got to: the last block whose token logs it applied, and the balances
-- built from them. Saved as it goes, so a restart reads only the blocks since, not the contract's
-- whole history again (a free RPC plan reads 10 blocks a request: a day of Base Sepolia is 43,200).
-- One row per contract: a new contract starts from its deployment block.

CREATE TABLE chain_watch (
  contract   text PRIMARY KEY, -- lowercased address
  cursor     bigint NOT NULL,
  balances   jsonb NOT NULL,   -- { "<lowercased address>": "<base units, decimal>" }
  saved_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Guided-demo stories: a run of the guided demo, opened by anyone without a login. Its key (kept by
-- the browser that opened it; only its sha256 is stored here) gives power over that story's own
-- partners only: approving their payments as each officer, freezing their wallets. See story.ts.

CREATE TABLE stories (
  id         text PRIMARY KEY,
  key_hash   text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE customers ADD COLUMN story_id text REFERENCES stories (id);
CREATE INDEX customers_story ON customers (story_id);

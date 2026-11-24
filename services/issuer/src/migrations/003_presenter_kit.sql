-- The presenter kit: the demo partner's credentials, so whoever presents a demo signs in as that
-- partner in one click. One row, sealed with a key derived from PRESENTER_CODE (presenter.ts): the
-- database alone does not reveal an API key, a bank login or a wallet key.

CREATE TABLE presenter_kit (
  id         integer PRIMARY KEY CHECK (id = 1),
  sealed     text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

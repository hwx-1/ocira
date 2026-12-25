-- One portable profile per account and stable Bot ID. A deleted Bot retains
-- only its key, so a second desktop cannot re-upload an obsolete copy.
CREATE TABLE IF NOT EXISTS account_bots (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  version TEXT,
  profile TEXT,
  PRIMARY KEY (user_id, bot_id),
  CHECK ((version IS NULL) = (profile IS NULL))
);

REVOKE ALL ON account_bots FROM PUBLIC;
DO $$
DECLARE client_role TEXT;
BEGIN
  FOR client_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
  LOOP
    EXECUTE format('REVOKE ALL ON account_bots FROM %I', client_role);
  END LOOP;
END $$;

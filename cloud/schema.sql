-- Keys can be rotated without rewriting the owner's historical rounds.
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  digest TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL DEFAULT 0,
  operation TEXT NOT NULL,
  changed INTEGER NOT NULL,
  state TEXT
);
CREATE TABLE IF NOT EXISTS rounds (
  owner TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (owner, id)
) WITHOUT ROWID;

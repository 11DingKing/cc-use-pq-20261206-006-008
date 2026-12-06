export const SCHEMA = `
CREATE TABLE identity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  registry TEXT NOT NULL
) STRICT;
CREATE TABLE stores (
  id TEXT PRIMARY KEY,
  active INTEGER NOT NULL,
  pending INTEGER,
  highest INTEGER NOT NULL
) STRICT;
CREATE TABLE releases (
  store TEXT NOT NULL REFERENCES stores(id),
  revision INTEGER NOT NULL,
  base INTEGER,
  state TEXT NOT NULL CHECK(state IN ('staging','active','retired','aborted')),
  request_id TEXT,
  requested_by TEXT NOT NULL,
  input TEXT NOT NULL CHECK(json_valid(input)),
  plan TEXT NOT NULL CHECK(json_valid(plan)),
  digest TEXT NOT NULL,
  decision TEXT CHECK(decision IN ('activate','abort')),
  decision_id TEXT,
  decided_by TEXT,
  PRIMARY KEY(store, revision),
  UNIQUE(store, request_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE frames (
  store TEXT NOT NULL,
  revision INTEGER NOT NULL,
  terminal TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('prepare','switch')),
  digest TEXT NOT NULL,
  packet TEXT NOT NULL CHECK(json_valid(packet)),
  PRIMARY KEY(store, revision, terminal, kind),
  FOREIGN KEY(store, revision) REFERENCES releases(store, revision)
) STRICT, WITHOUT ROWID;
CREATE TABLE terminal_state (
  store TEXT NOT NULL REFERENCES stores(id),
  terminal TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  shown_revision INTEGER,
  shown_seq INTEGER NOT NULL DEFAULT 0,
  fault_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(store, terminal)
) STRICT, WITHOUT ROWID;
CREATE TABLE receipts (
  store TEXT NOT NULL,
  terminal TEXT NOT NULL,
  seq INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('prepared','shown','fault')),
  digest TEXT NOT NULL,
  packet TEXT NOT NULL CHECK(json_valid(packet)),
  PRIMARY KEY(store, terminal, seq),
  FOREIGN KEY(store, terminal) REFERENCES terminal_state(store, terminal),
  FOREIGN KEY(store, revision) REFERENCES releases(store, revision)
) STRICT, WITHOUT ROWID;
CREATE INDEX prepared_lookup ON receipts(store, revision, terminal, seq) WHERE kind = 'prepared';
CREATE TABLE events (
  serial INTEGER PRIMARY KEY,
  store TEXT NOT NULL REFERENCES stores(id),
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  type TEXT NOT NULL,
  detail TEXT NOT NULL CHECK(json_valid(detail))
) STRICT;
CREATE INDEX store_events ON events(store, serial);
`;

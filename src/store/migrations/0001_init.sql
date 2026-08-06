-- ateam M0 schema, migration 0001.
--
-- This file IS the canonical schema. It was previously duplicated as
-- src/store/schema.sql; that copy is gone, because two identical files with
-- nothing enforcing their agreement is drift with extra steps — it goes wrong
-- at migration 0002, when someone updates one of them.
--
-- Pragmas are set on open, not here: journal_mode=WAL, synchronous=NORMAL,
-- foreign_keys=ON.
--
-- No module outside src/store/ contains a SQL string. That single rule is what
-- lets the schema evolve during the build without breaking four other agents.
--
-- NOTE FOR THE MIGRATION RUNNER: `tsc --build` copies no non-TS assets, so
-- this file reaches dist/ only via scripts/copy-assets.mjs in `pnpm build`.
-- Without that step the binary at dist/cli/index.js — which package.json
-- `bin` points at — cannot read its own schema, and nothing in CI notices,
-- because CI compiles the binary but never executes it.

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE scan_runs (
  id             INTEGER PRIMARY KEY,
  started_at     TEXT NOT NULL,
  finished_at    TEXT,
  -- Stamped on every row a run touches, so a reader-logic change is
  -- diagnosable later rather than being indistinguishable from a corpus change.
  reader_version TEXT NOT NULL,
  args_json      TEXT NOT NULL
);

CREATE TABLE projects (
  id           INTEGER PRIMARY KEY,
  -- The encoded directory name, e.g. '-Users-tlj-local-ateam'.
  dir_name     TEXT NOT NULL UNIQUE,
  decoded_path TEXT NOT NULL
);

CREATE TABLE files (
  id                INTEGER PRIMARY KEY,
  project_id        INTEGER NOT NULL REFERENCES projects(id),
  path              TEXT NOT NULL UNIQUE,
  -- 1 = top-level session (where humans type); 3 and 5 = subagent transcripts.
  -- Deliberately NOT constrained to (1,3,5). A deeper nesting is plausible —
  -- the corpus grew seven record types in the days between this spec being
  -- written and implemented — and a CHECK would turn that into a hard failure
  -- on corpus data, violating the rule that corpus surprises are values. An
  -- unexpected depth is recorded and reported, never fatal.
  depth             INTEGER NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('session', 'subagent')),
  -- Derived from the path. No FK: a subagent file may be inventoried before
  -- its parent session is parsed.
  parent_session_id TEXT,
  size_bytes        INTEGER NOT NULL,
  mtime_ms          INTEGER NOT NULL,
  parsed            INTEGER NOT NULL DEFAULT 0,
  last_scan_run_id  INTEGER REFERENCES scan_runs(id)
);
CREATE INDEX idx_files_project ON files(project_id);

CREATE TABLE sessions (
  -- Always equal to the transcript filename's stem. Verified over 200 files:
  -- one sessionId per file, always matching the stem.
  id                TEXT PRIMARY KEY,
  project_id        INTEGER NOT NULL REFERENCES projects(id),
  -- CASCADE because the corpus is live and mutable: a session deleted from
  -- disk must be removable from the store, or criterion 1's agreement with
  -- `find` drifts upward permanently.
  file_id           INTEGER NOT NULL UNIQUE REFERENCES files(id) ON DELETE CASCADE,
  parent_session_id TEXT,
  started_at        TEXT,
  ended_at          TEXT,
  -- From the LAST last-prompt record in file order. Those records are an
  -- append-only checkpoint stream (111 of 120 sampled files carry several,
  -- one carries 38), not a session attribute.
  leaf_uuid         TEXT,
  cc_version        TEXT,
  record_count      INTEGER NOT NULL,
  -- Per-type counts for records with no uuid, plus unrecognised types.
  -- A JSON map rather than columns, so a new record type needs no migration —
  -- seven types appeared between the spec being written and being implemented.
  unknown_type_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_sessions_project ON sessions(project_id);

-- The conversation tree. Skeleton only: bodies live in prompts and turns.
-- Only the four record types that carry a uuid are inserted here (user,
-- assistant, attachment, system). The other thirteen are session-level
-- annotations with no node identity — see ADR-0003.
CREATE TABLE records (
  uuid          TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  parent_uuid   TEXT,
  type          TEXT NOT NULL,
  timestamp     TEXT,
  is_sidechain  INTEGER NOT NULL DEFAULT 0,
  on_final_path INTEGER NOT NULL DEFAULT 0
);
-- Per-file delete-then-reinsert, and per-session tree loads.
CREATE INDEX idx_records_session ON records(session_id);
-- The leaf-to-root walk, without a full table scan per session.
CREATE INDEX idx_records_parent ON records(parent_uuid);

-- Every user record, machine-authored or not. Filtering happens by reading
-- is_human, never by omission, so corpus stats can report the ratio and
-- corpus verify can check it against the [2%, 8%] band.
CREATE TABLE prompts (
  uuid          TEXT PRIMARY KEY REFERENCES records(uuid) ON DELETE CASCADE,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  project_id    INTEGER NOT NULL REFERENCES projects(id),
  -- For array content, text blocks joined by newline. The extraction rule is
  -- pinned in the spec because label rows hash this text.
  text          TEXT NOT NULL,
  prompt_source TEXT NOT NULL,
  origin_kind   TEXT,
  is_human      INTEGER NOT NULL,
  on_final_path INTEGER NOT NULL,
  is_sidechain  INTEGER NOT NULL DEFAULT 0,
  timestamp     TEXT NOT NULL,
  git_branch    TEXT,
  cwd           TEXT,
  -- Denormalized from files.depth. The human-prompt rate band [2%, 8%] is
  -- defined over DEPTH-1 records only (3.63% at depth 1 vs 1.15% across all
  -- depths), so corpus verify runs this filter on every check. Reaching it via
  -- prompts -> sessions -> files is a full scan of ~85k rows with two nested
  -- lookups each; this column makes it an index seek.
  is_depth1     INTEGER NOT NULL
);
-- THE hot predicate: every sample, baseline query and extractor starts here.
CREATE INDEX idx_prompts_human ON prompts(is_human, on_final_path);
CREATE INDEX idx_prompts_session ON prompts(session_id);
-- The verify harness's rate check, which runs against the full corpus.
CREATE INDEX idx_prompts_depth1 ON prompts(is_depth1, is_human);

-- Four-way token accounting, one row per assistant record. Never collapsed to
-- a single number: cache reads exceed raw input by ~350x across the corpus.
CREATE TABLE turns (
  uuid                  TEXT PRIMARY KEY REFERENCES records(uuid) ON DELETE CASCADE,
  session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  model                 TEXT NOT NULL,
  input_tokens          INTEGER NOT NULL,
  output_tokens         INTEGER NOT NULL,
  cache_creation_tokens INTEGER NOT NULL,
  cache_read_tokens     INTEGER NOT NULL,
  timestamp             TEXT NOT NULL
);
CREATE INDEX idx_turns_session ON turns(session_id);
-- Billable-equivalent is computed per model, so grouping by it is a hot path.
CREATE INDEX idx_turns_model ON turns(model);

CREATE TABLE anomalies (
  id          INTEGER PRIMARY KEY,
  scan_run_id INTEGER NOT NULL REFERENCES scan_runs(id),
  file_path   TEXT NOT NULL,
  line_no     INTEGER,
  kind        TEXT NOT NULL,
  -- The rejected field, for schema-mismatch anomalies. A column rather than
  -- free text inside `detail`, because the spec requires per-field rejection
  -- reasons RANKED in corpus stats — ranking by GROUP BY over parsed prose
  -- would mean the walker and store agents inventing a shared string format.
  field       TEXT,
  detail      TEXT NOT NULL
);
CREATE INDEX idx_anomalies_run ON anomalies(scan_run_id);
CREATE INDEX idx_anomalies_kind_field ON anomalies(kind, field);

-- Labeling ------------------------------------------------------------------

CREATE TABLE label_sets (
  id         INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL,
  seed       INTEGER NOT NULL,
  n          INTEGER NOT NULL,
  strategy   TEXT NOT NULL CHECK (strategy IN ('uniform', 'stratified'))
);

-- A drawn sample is a FROZEN ARTIFACT, not a view over live rows.
--
-- Hence text and prompt_sha256 are copied in, and there is deliberately NO
-- foreign key to prompts. Three things follow, and all three matter:
--
--  1. A rescan cannot fail. With an FK, the delete-then-reinsert in
--     loadSession hits a label_items child row and aborts — so once the author
--     has hand-labeled, every subsequent `corpus scan` breaks on those
--     sessions. Since the plan draws the sample at the first scan and labels
--     over the following days while scans continue, that is the normal path.
--  2. The evaluation set cannot be silently destroyed. ON DELETE CASCADE would
--     "fix" the rescan by deleting the hand-labeled ground truth, which is the
--     most expensive artifact in M0.
--  3. prompt_sha256 becomes a real check. Recomputing it from current
--     prompts.text at read time would always match by construction; frozen, it
--     detects exactly the drift it exists to detect.
--
-- Position is part of the reproducibility guarantee, not a display detail: a
-- resumed labeling session must present prompts in the same sequence.
CREATE TABLE label_items (
  label_set_id  INTEGER NOT NULL REFERENCES label_sets(id),
  prompt_uuid   TEXT NOT NULL,
  position      INTEGER NOT NULL,
  text          TEXT NOT NULL,
  prompt_sha256 TEXT NOT NULL,
  PRIMARY KEY (label_set_id, prompt_uuid)
);

CREATE TABLE labels (
  label_set_id  INTEGER NOT NULL,
  prompt_uuid   TEXT NOT NULL,
  -- 'human' or 'machine:<model>'. Both coexist; human is ground truth, and the
  -- labeling UI never shows machine labels (anti-anchoring).
  --
  -- Deliberately NO CHECK constraint here, unlike tier/dimension/polarity
  -- below — changing the schema after 0001 ships is spec:399 ask-first, and
  -- SQLite has no ALTER COLUMN, so adding one now means a full 12-step table
  -- rebuild on the table holding the hand labels. `db.ts`'s `rowToLabel`
  -- (`isLabeler`) enforces this shape in code instead, on every read. FOR A
  -- FUTURE 0002 MIGRATION: the obvious form is a trap — `LIKE 'machine:%'` is
  -- CASE-INSENSITIVE in SQLite and would let 'MACHINE:foo' pass; it must be
  -- `GLOB 'machine:*'` (`CHECK (labeler = 'human' OR labeler GLOB 'machine:*')`).
  labeler       TEXT NOT NULL,
  is_feedback   INTEGER NOT NULL,
  tier          TEXT CHECK (tier IN ('executable', 'judged', 'one-off')),
  cross_project INTEGER,
  dimension     TEXT CHECK (dimension IN ('process', 'output')),
  polarity      TEXT CHECK (polarity IN ('standing', 'negative', 'praise')),
  -- SHA-256 of the prompt text this label was applied to. label report
  -- hard-fails on a mismatch: a misaligned evaluation set would poison every
  -- M1 score with no error message ever.
  prompt_sha256 TEXT NOT NULL,
  labeled_at    TEXT NOT NULL,
  notes         TEXT,
  -- Resumability and human/machine coexistence both fall out of this key.
  PRIMARY KEY (label_set_id, prompt_uuid, labeler),
  FOREIGN KEY (label_set_id, prompt_uuid) REFERENCES label_items(label_set_id, prompt_uuid)
);

-- Copy-on-write fingerprint revisions ----------------------------------------

CREATE TABLE fingerprint_revisions (
  -- AUTOINCREMENT so ids are never reused, even after a delete that the
  -- triggers below make impossible anyway.
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Transaction time: when we learned it.
  created_at        TEXT NOT NULL,
  -- Valid time: the corpus horizon this extraction saw. The hook any later
  -- fingerprint-decay policy will need.
  as_of             TEXT NOT NULL,
  -- UNIQUE keeps the chain linear for non-root revisions: two rows cannot
  -- supersede the same ancestor.
  supersedes        INTEGER UNIQUE REFERENCES fingerprint_revisions(id),
  extractor_version TEXT NOT NULL,
  -- Canonical JSON bytes, written once and read back verbatim.
  payload           BLOB NOT NULL,
  payload_sha256    TEXT NOT NULL
);

-- UNIQUE alone does NOT make the chain linear, because SQL permits unlimited
-- NULLs in a UNIQUE column — so two concurrent appends against a fresh
-- database both insert a root and head() becomes ambiguous, with no error.
-- A partial index closes the root case, which UNIQUE cannot.
-- Indexed on a CONSTANT, not on `supersedes`: indexing the column itself would
-- not work, because NULLs are distinct from one another and every root row
-- would get its own index entry. A constant makes all roots collide on one key.
CREATE UNIQUE INDEX idx_fp_single_root
  ON fingerprint_revisions((1))
  WHERE supersedes IS NULL;

-- "Never overwrite a revision" as a database guarantee rather than a
-- code-review hope. Even a buggy migration cannot rewrite history.
CREATE TRIGGER fp_rev_no_update BEFORE UPDATE ON fingerprint_revisions
BEGIN
  SELECT RAISE(ABORT, 'fingerprint revisions are append-only');
END;

CREATE TRIGGER fp_rev_no_delete BEFORE DELETE ON fingerprint_revisions
BEGIN
  SELECT RAISE(ABORT, 'fingerprint revisions are append-only');
END;

-- The retrospective baseline. Success criterion 7 says stored, not merely
-- displayed: this is the pre-install control group that replaces weekly A/B
-- testing, so it has to survive the report being regenerated.
CREATE TABLE baseline_metrics (
  id                INTEGER PRIMARY KEY,
  computed_at       TEXT NOT NULL,
  scan_run_id       INTEGER NOT NULL REFERENCES scan_runs(id),
  preference_slug   TEXT NOT NULL,
  restatement_count INTEGER NOT NULL,
  session_count     INTEGER NOT NULL,
  day_span          INTEGER NOT NULL,
  project_count     INTEGER NOT NULL,
  evidence_json     TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_baseline_unique ON baseline_metrics(scan_run_id, preference_slug);

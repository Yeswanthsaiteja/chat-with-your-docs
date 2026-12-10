-- 0001_init: full schema, tenant isolation via Row-Level Security.
--
-- Isolation model
--   * Migrations run as the database owner (superuser in the compose setup).
--   * The API and worker connect as `app_user`, which is NOT the table owner and
--     does NOT have BYPASSRLS, so every policy below applies to it.
--   * Each request / job runs in a transaction that does
--       SELECT set_config('app.user_id', '<uuid>', true)
--     and every tenant policy compares against app_current_user_id().
--     If the setting is missing the function returns NULL and NO rows match.
--   * FORCE ROW LEVEL SECURITY means even the owner is subject to policies
--     (superusers still bypass; that is only the migration connection).
--   * Composite foreign keys (child.parent_id, child.user_id) -> parent(id, user_id)
--     make it impossible for a child row to point at another tenant's parent.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE FUNCTION app_current_user_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

-- ---------------------------------------------------------------- users / auth
CREATE TABLE users (
  id            uuid PRIMARY KEY,
  email         citext NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   bytea NOT NULL UNIQUE,          -- sha256 of the cookie token; raw token never stored
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

-- ---------------------------------------------------------------- documents
-- Logical identity of a document: one per (user, normalized filename).
CREATE TABLE documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name    text NOT NULL,
  normalized_name text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, normalized_name),
  UNIQUE (id, user_id)
);

CREATE TYPE version_status AS ENUM ('queued', 'processing', 'ready', 'failed', 'unsupported');

-- Concrete uploaded files. Exactly one live (retired_at IS NULL) version per document.
-- Retired versions keep only metadata: their chunks, embeddings and blob are purged.
CREATE TABLE document_versions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL,
  document_id       uuid NOT NULL,
  version_no        int  NOT NULL CHECK (version_no >= 1),
  original_filename text NOT NULL,
  mime              text NOT NULL,
  size_bytes        bigint NOT NULL CHECK (size_bytes >= 0),
  sha256            bytea NOT NULL,
  blob_key          text,                      -- NULL once the blob has been purged
  page_count        int,
  status            version_status NOT NULL DEFAULT 'queued',
  status_detail     text,                      -- user-facing reason; never document content
  progress          jsonb,                     -- e.g. {"pages_done": 40, "pages_total": 300}
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  retired_at        timestamptz,
  FOREIGN KEY (document_id, user_id) REFERENCES documents(id, user_id) ON DELETE CASCADE,
  UNIQUE (document_id, version_no),
  UNIQUE (id, user_id)
);
CREATE UNIQUE INDEX document_versions_one_live
  ON document_versions(document_id) WHERE retired_at IS NULL;
-- Duplicate detection: the same bytes may not be live twice for one user.
CREATE UNIQUE INDEX document_versions_live_sha
  ON document_versions(user_id, sha256) WHERE retired_at IS NULL;
CREATE INDEX document_versions_user_idx ON document_versions(user_id, status);

-- ---------------------------------------------------------------- chunks
CREATE TYPE chunk_kind AS ENUM ('text', 'table');

CREATE TABLE chunks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  version_id   uuid NOT NULL,
  ordinal      int  NOT NULL,
  kind         chunk_kind NOT NULL,
  heading_path text,                           -- "Section A > Subsection B"
  page_start   int,                            -- NULL for formats without pages (DOCX/TXT/MD)
  page_end     int,
  page_spans   jsonb,                          -- [{"offset":0,"page":3}, ...] maps char offsets in content -> page
  content      text NOT NULL,                  -- clean text shown to users and used for quote verification
  embed_text   text NOT NULL,                  -- content prefixed with document title + heading context
  token_count  int  NOT NULL,
  embedding    vector(384),                    -- dimension must match the Embedder (bge-small-en-v1.5)
  tsv          tsvector GENERATED ALWAYS AS (to_tsvector('english', embed_text)) STORED,
  tsv_simple   tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (version_id, user_id) REFERENCES document_versions(id, user_id) ON DELETE CASCADE,
  UNIQUE (version_id, ordinal),
  UNIQUE (id, user_id)
);
CREATE INDEX chunks_user_version_idx ON chunks(user_id, version_id);
CREATE INDEX chunks_embedding_hnsw ON chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX chunks_tsv_gin ON chunks USING gin (tsv);
CREATE INDEX chunks_tsv_simple_gin ON chunks USING gin (tsv_simple);

-- ---------------------------------------------------------------- job queue (no content, no RLS)
-- The worker must claim jobs across all users (FOR UPDATE SKIP LOCKED) before it
-- knows whose job it is, so this table holds only ids and status. Processing a
-- job then happens inside a transaction scoped to job.user_id.
CREATE TYPE job_status AS ENUM ('queued', 'running', 'done', 'failed');

CREATE TABLE ingestion_jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version_id   uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  status       job_status NOT NULL DEFAULT 'queued',
  attempts     int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 3,
  run_after    timestamptz NOT NULL DEFAULT now(),
  locked_by    text,
  locked_at    timestamptz,
  last_error   text,                           -- error class/message only; never document content
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ingestion_jobs_claim_idx ON ingestion_jobs(run_after) WHERE status = 'queued';
CREATE INDEX ingestion_jobs_version_idx ON ingestion_jobs(version_id);

-- Outbox for file deletion: rows are written in the same transaction that deletes
-- the DB records; files are removed (idempotently) right after commit and by the worker.
CREATE TABLE blob_deletions (
  id         bigserial PRIMARY KEY,
  blob_key   text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- chat
CREATE TABLE conversations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title              text NOT NULL DEFAULT 'New conversation',
  scope_document_ids uuid[],                   -- NULL = all current documents
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX conversations_user_idx ON conversations(user_id, updated_at DESC);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL,
  conversation_id uuid NOT NULL,
  role            text NOT NULL CHECK (role IN ('user', 'assistant')),
  content         text NOT NULL DEFAULT '',    -- user question; assistant text lives in message_claims
  status          text NOT NULL DEFAULT 'answered'
                  CHECK (status IN ('answered', 'not_found', 'redacted', 'error')),
  meta            jsonb NOT NULL DEFAULT '{}', -- e.g. {"dropped_claims": 1}; never document content
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, user_id) REFERENCES conversations(id, user_id) ON DELETE CASCADE,
  UNIQUE (id, user_id)
);
CREATE INDEX messages_conversation_idx ON messages(conversation_id, created_at);

-- The assistant answer is the ordered list of verified claims.
CREATE TABLE message_claims (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL,
  message_id uuid NOT NULL,
  ordinal    int  NOT NULL,
  text       text NOT NULL,
  FOREIGN KEY (message_id, user_id) REFERENCES messages(id, user_id) ON DELETE CASCADE,
  UNIQUE (id, user_id)
);
CREATE INDEX message_claims_message_idx ON message_claims(message_id, ordinal);

-- Snapshot of each verified citation. Deleting a document cascades here; the
-- application then removes claims left without citations and redacts messages.
CREATE TABLE claim_citations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  claim_id    uuid NOT NULL,
  document_id uuid NOT NULL,
  version_id  uuid NOT NULL,
  chunk_id    uuid REFERENCES chunks(id) ON DELETE SET NULL,
  doc_name    text NOT NULL,
  version_no  int  NOT NULL,
  page        int,
  section     text,
  quote       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (claim_id, user_id)    REFERENCES message_claims(id, user_id)    ON DELETE CASCADE,
  FOREIGN KEY (document_id, user_id) REFERENCES documents(id, user_id)         ON DELETE CASCADE,
  FOREIGN KEY (version_id, user_id)  REFERENCES document_versions(id, user_id) ON DELETE CASCADE
);
CREATE INDEX claim_citations_claim_idx ON claim_citations(claim_id);
CREATE INDEX claim_citations_document_idx ON claim_citations(document_id);

-- ---------------------------------------------------------------- RLS
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON users
  USING (id = app_current_user_id())
  WITH CHECK (id = app_current_user_id());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'sessions', 'documents', 'document_versions', 'chunks',
    'conversations', 'messages', 'message_claims', 'claim_citations'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id())',
      t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------- auth bootstrap functions
-- Login and session lookup happen before we know the user id, so they cannot run
-- under a tenant policy. These SECURITY DEFINER functions are the ONLY way for
-- app_user to read across tenants, and each returns the minimum needed.

CREATE FUNCTION auth_find_user_by_email(p_email citext)
  RETURNS TABLE (id uuid, password_hash text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT u.id, u.password_hash FROM users u WHERE u.email = p_email $$;

CREATE FUNCTION auth_user_for_session(p_token_hash bytea)
  RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT s.user_id FROM sessions s WHERE s.token_hash = p_token_hash AND s.expires_at > now() $$;

CREATE FUNCTION auth_email_exists(p_email citext)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM users WHERE email = p_email) $$;

REVOKE ALL ON FUNCTION auth_find_user_by_email(citext) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_user_for_session(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_email_exists(citext) FROM PUBLIC;

-- ---------------------------------------------------------------- grants for the runtime role
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;
GRANT EXECUTE ON FUNCTION app_current_user_id() TO app_user;
GRANT EXECUTE ON FUNCTION auth_find_user_by_email(citext) TO app_user;
GRANT EXECUTE ON FUNCTION auth_user_for_session(bytea) TO app_user;
GRANT EXECUTE ON FUNCTION auth_email_exists(citext) TO app_user;
REVOKE ALL ON schema_migrations FROM app_user;

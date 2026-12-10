-- Per-user, per-day LLM token usage, for the daily budget that caps cost abuse.
-- Counts only: never prompts, questions or output.
CREATE TABLE llm_usage (
  user_id       uuid   NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day           date   NOT NULL,
  input_tokens  bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  PRIMARY KEY (user_id, day)
);

ALTER TABLE llm_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON llm_usage
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON llm_usage TO app_user;

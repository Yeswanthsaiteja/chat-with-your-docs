// Loaded before every test file (before src/config.ts is imported).
process.env.NODE_ENV = "test";
const base = process.env.TEST_DATABASE_HOST ?? "localhost:5432";
process.env.DATABASE_URL ??= `postgres://app_user:app_user_dev_password@${base}/docchat_test`;
process.env.MIGRATION_DATABASE_URL ??= `postgres://postgres:postgres_dev_password@${base}/docchat_test`;
// Real embedding model (tests need real retrieval behaviour). Downloaded once into the repo-level cache locally;
// baked into the image under Docker.
process.env.EMBED_MODEL_DIR ??= new URL("../../../.models/", import.meta.url).pathname;
process.env.EMBED_ALLOW_REMOTE ??= "true";

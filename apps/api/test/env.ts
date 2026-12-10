// Loaded before every test file (before src/config.ts is imported).
process.env.NODE_ENV = "test";
const base = process.env.TEST_DATABASE_HOST ?? "localhost:5432";
process.env.DATABASE_URL ??= `postgres://app_user:app_user_dev_password@${base}/docchat_test`;
process.env.MIGRATION_DATABASE_URL ??= `postgres://postgres:postgres_dev_password@${base}/docchat_test`;

import pg from "pg";
import { runMigrations } from "../src/db/migrate.js";

/**
 * Creates a fresh `docchat_test` database and migrates it, so tests never touch
 * the dev database. Requires the compose `db` service (or any pgvector Postgres).
 */
export default async function setup() {
  const host = process.env.TEST_DATABASE_HOST ?? "localhost:5432";
  const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? `postgres://postgres:postgres_dev_password@${host}/postgres`;
  const testUrl = adminUrl.replace(/\/[^/]+$/, "/docchat_test");

  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query("DROP DATABASE IF EXISTS docchat_test WITH (FORCE)");
  await admin.query("CREATE DATABASE docchat_test");
  await admin.end();

  await runMigrations({ connectionString: testUrl, appUserPassword: "app_user_dev_password" });
}

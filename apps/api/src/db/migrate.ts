import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

/**
 * Minimal SQL migration runner.
 *  - Applies migrations/NNNN_*.sql in order, each in its own transaction.
 *  - Records filename + sha256; refuses to run if an applied file was edited.
 *  - Holds a Postgres advisory lock so concurrent starts can't race.
 *  - Ensures the runtime role `app_user` exists (password from env) BEFORE the
 *    migrations, because they GRANT to it.
 */
const LOCK_KEY = 727_001;

export function defaultMigrationsDir(): string {
  // Works from src/db (tsx) and from dist/ (bundled): look for ../migrations or ../../migrations.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return process.env.MIGRATIONS_DIR ?? path.resolve(here, here.endsWith(path.join("src", "db")) ? "../../migrations" : "../migrations");
}

export async function runMigrations(opts: {
  connectionString: string;
  appUserPassword: string;
  dir?: string;
  log?: (msg: string) => void;
}): Promise<string[]> {
  const log = opts.log ?? (() => {});
  const dir = opts.dir ?? defaultMigrationsDir();
  const client = new pg.Client({ connectionString: opts.connectionString });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);

    const pw = client.escapeLiteral(opts.appUserPassword);
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
          CREATE ROLE app_user LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD ${pw};
        ELSE
          ALTER ROLE app_user LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${pw};
        END IF;
      END $$;`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   text PRIMARY KEY,
        sha256     text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const done = new Map<string, string>(
      (await client.query<{ filename: string; sha256: string }>("SELECT filename, sha256 FROM schema_migrations")).rows.map(
        (r) => [r.filename, r.sha256],
      ),
    );

    const files = (await readdir(dir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    for (const file of files) {
      const body = await readFile(path.join(dir, file), "utf8");
      const sha = createHash("sha256").update(body).digest("hex");
      const prev = done.get(file);
      if (prev) {
        if (prev !== sha) throw new Error(`Migration ${file} was modified after being applied. Add a new migration instead.`);
        continue;
      }
      log(`applying ${file}`);
      await client.query("BEGIN");
      try {
        await client.query(body);
        await client.query("INSERT INTO schema_migrations(filename, sha256) VALUES ($1, $2)", [file, sha]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
      applied.push(file);
    }
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    await client.end();
  }
}

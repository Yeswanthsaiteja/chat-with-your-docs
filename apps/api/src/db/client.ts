import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import pg from "pg";
import { config } from "../config.js";
import type { Database } from "./schema.js";

export type Db = Kysely<Database>;
export type Tx = Transaction<Database>;

export function createDb(connectionString: string, max = 10): Db {
  const pool = new pg.Pool({ connectionString, max });
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

/** Runtime database handle, connected as app_user (RLS applies). */
export const db: Db = createDb(config.DATABASE_URL);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Run `fn` in a transaction whose RLS context is `userId`.
 *
 * This is the ONLY sanctioned way to touch tenant tables. `set_config(..., true)`
 * is transaction-local, so the setting can never leak to the next request that
 * reuses the pooled connection.
 */
export async function withUser<T>(database: Db, userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!UUID_RE.test(userId)) throw new Error("withUser: invalid user id");
  return database.transaction().execute(async (tx) => {
    await sql`SELECT set_config('app.user_id', ${userId}, true)`.execute(tx);
    return fn(tx);
  });
}

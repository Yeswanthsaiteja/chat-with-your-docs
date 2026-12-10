import { randomUUID } from "node:crypto";
import { createDb, type Db } from "../src/db/client.js";

/** Owner connection (superuser): bypasses RLS. Use ONLY to arrange fixtures and to assert on raw state. */
export function ownerDb(): Db {
  return createDb(process.env.MIGRATION_DATABASE_URL!, 2);
}

/** Runtime connection as app_user: exactly what the API and worker use. */
export function appDb(): Db {
  return createDb(process.env.DATABASE_URL!, 4);
}

export async function insertUser(owner: Db, email = `${randomUUID()}@example.test`): Promise<string> {
  const id = randomUUID();
  await owner.insertInto("users").values({ id, email, password_hash: "x" }).execute();
  return id;
}

import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withUser, type Db } from "../src/db/client.js";
import { TENANT_TABLES } from "../src/db/schema.js";
import { appDb, insertUser, ownerDb } from "./helpers.js";

/**
 * Proves isolation is enforced by Postgres itself, independent of any route
 * handler: app_user with app.user_id = B sees none of A's rows in any tenant table.
 */
describe("row-level security (data layer)", () => {
  let owner: Db;
  let app: Db;
  let userA: string;
  let userB: string;

  beforeAll(async () => {
    owner = ownerDb();
    app = appDb();
    userA = await insertUser(owner);
    userB = await insertUser(owner);

    // One row of A's data in every tenant table.
    const docId = randomUUID();
    const versionId = randomUUID();
    const chunkId = randomUUID();
    const convId = randomUUID();
    const msgId = randomUUID();
    const claimId = randomUUID();
    await owner.insertInto("sessions").values({ user_id: userA, token_hash: randomBytes(32), expires_at: new Date(Date.now() + 3600_000) }).execute();
    await owner.insertInto("documents").values({ id: docId, user_id: userA, display_name: "A.pdf", normalized_name: "a.pdf" }).execute();
    await owner
      .insertInto("document_versions")
      .values({ id: versionId, user_id: userA, document_id: docId, version_no: 1, original_filename: "A.pdf", mime: "application/pdf", size_bytes: 10, sha256: randomBytes(32), status: "ready" })
      .execute();
    await owner
      .insertInto("chunks")
      .values({ id: chunkId, user_id: userA, version_id: versionId, ordinal: 0, kind: "text", content: "secret of A", embed_text: "secret of A", token_count: 3 })
      .execute();
    await owner.insertInto("conversations").values({ id: convId, user_id: userA }).execute();
    await owner.insertInto("messages").values({ id: msgId, user_id: userA, conversation_id: convId, role: "assistant" }).execute();
    await owner.insertInto("message_claims").values({ id: claimId, user_id: userA, message_id: msgId, ordinal: 0, text: "claim" }).execute();
    await owner
      .insertInto("claim_citations")
      .values({ user_id: userA, claim_id: claimId, document_id: docId, version_id: versionId, chunk_id: chunkId, doc_name: "A.pdf", version_no: 1, quote: "secret of A" })
      .execute();
    await owner.insertInto("llm_usage").values({ user_id: userA, day: "2026-01-01", input_tokens: 10, output_tokens: 5 }).execute();
  });

  afterAll(async () => {
    await app.destroy();
    await owner.destroy();
  });

  it("owner can see A's data in every tenant table (fixture sanity check)", async () => {
    for (const t of TENANT_TABLES) {
      const col = t === "users" ? "id" : "user_id";
      const { rows } = await sql<{ n: string }>`SELECT count(*)::text AS n FROM ${sql.table(t)} WHERE ${sql.ref(col)} = ${userA}`.execute(owner);
      expect(Number(rows[0]!.n), t).toBeGreaterThan(0);
    }
  });

  it("user B sees zero of A's rows in every tenant table, even with an explicit WHERE on A's id", async () => {
    await withUser(app, userB, async (tx) => {
      for (const t of TENANT_TABLES) {
        const col = t === "users" ? "id" : "user_id";
        const { rows } = await sql<{ n: string }>`SELECT count(*)::text AS n FROM ${sql.table(t)} WHERE ${sql.ref(col)} = ${userA}`.execute(tx);
        expect(Number(rows[0]!.n), t).toBe(0);
      }
    });
  });

  it("with no user context set, app_user sees nothing at all", async () => {
    for (const t of TENANT_TABLES) {
      const { rows } = await sql<{ n: string }>`SELECT count(*)::text AS n FROM ${sql.table(t)}`.execute(app);
      expect(Number(rows[0]!.n), t).toBe(0);
    }
  });

  it("user B cannot update or delete A's rows by guessed id", async () => {
    await withUser(app, userB, async (tx) => {
      const upd = await tx.updateTable("documents").set({ display_name: "pwned" }).where("user_id", "=", userA).executeTakeFirst();
      expect(Number(upd.numUpdatedRows)).toBe(0);
      const del = await tx.deleteFrom("chunks").where("user_id", "=", userA).executeTakeFirst();
      expect(Number(del.numDeletedRows)).toBe(0);
    });
    const { rows } = await sql<{ n: string }>`SELECT count(*)::text AS n FROM chunks WHERE user_id = ${userA}`.execute(owner);
    expect(Number(rows[0]!.n)).toBe(1);
  });

  it("user B cannot insert rows that claim to belong to A", async () => {
    await expect(
      withUser(app, userB, (tx) =>
        tx.insertInto("conversations").values({ user_id: userA, title: "forged" }).execute(),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("app.user_id is transaction-local and does not leak to the next query on a pooled connection", async () => {
    await withUser(app, userA, async (tx) => {
      const { rows } = await sql<{ n: string }>`SELECT count(*)::text AS n FROM documents`.execute(tx);
      expect(Number(rows[0]!.n)).toBe(1);
    });
    const { rows } = await sql<{ n: string }>`SELECT count(*)::text AS n FROM documents`.execute(app);
    expect(Number(rows[0]!.n)).toBe(0);
  });

  it("app_user is not a superuser and cannot bypass RLS", async () => {
    const { rows } = await sql<{ rolsuper: boolean; rolbypassrls: boolean }>`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`.execute(app);
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("withUser rejects a non-uuid user id (no SQL reaches the DB)", async () => {
    await expect(withUser(app, "' OR 1=1 --", async () => 1)).rejects.toThrow(/invalid user id/);
  });
});

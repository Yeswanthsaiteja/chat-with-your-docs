import { sql } from "kysely";
import type { Tx } from "../db/client.js";

/** Tokens this user has spent today (UTC). Read inside withUser(), so RLS scopes it. */
export async function tokensUsedToday(tx: Tx, userId: string): Promise<number> {
  const row = await tx
    .selectFrom("llm_usage")
    .select(sql<string>`input_tokens + output_tokens`.as("n"))
    .where("user_id", "=", userId)
    .where(sql<boolean>`day = (now() at time zone 'utc')::date`)
    .executeTakeFirst();
  return Number(row?.n ?? 0);
}

export async function recordUsage(tx: Tx, userId: string, inputTokens: number, outputTokens: number): Promise<void> {
  if (inputTokens === 0 && outputTokens === 0) return;
  await sql`
    insert into llm_usage (user_id, day, input_tokens, output_tokens)
    values (${userId}, (now() at time zone 'utc')::date, ${inputTokens}, ${outputTokens})
    on conflict (user_id, day) do update
      set input_tokens = llm_usage.input_tokens + excluded.input_tokens,
          output_tokens = llm_usage.output_tokens + excluded.output_tokens
  `.execute(tx);
}

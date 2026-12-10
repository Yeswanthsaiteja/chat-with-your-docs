import type { DocumentDto, VersionDto, VersionStatus } from "@app/shared";
import type { Tx } from "../db/client.js";

/**
 * Document queries. Every function takes a transaction that withUser() has
 * already scoped to `userId`. The explicit user_id filters are defence in depth
 * on top of RLS, not the primary control.
 */

type VersionRow = {
  id: string;
  version_no: number;
  original_filename: string;
  mime: string;
  size_bytes: string | number;
  page_count: number | null;
  status: VersionStatus;
  status_detail: string | null;
  progress: unknown;
  created_at: Date;
  retired_at: Date | null;
};

const VERSION_COLS = [
  "id",
  "version_no",
  "original_filename",
  "mime",
  "size_bytes",
  "page_count",
  "status",
  "status_detail",
  "progress",
  "created_at",
  "retired_at",
] as const;

export function toVersionDto(v: VersionRow): VersionDto {
  const p = v.progress as { done?: unknown; total?: unknown; unit?: unknown } | null;
  return {
    id: v.id,
    versionNo: v.version_no,
    filename: v.original_filename,
    mime: v.mime,
    sizeBytes: Number(v.size_bytes),
    pageCount: v.page_count,
    status: v.status,
    statusDetail: v.status_detail,
    progress:
      p && typeof p.done === "number" && typeof p.total === "number"
        ? { done: p.done, total: p.total, unit: typeof p.unit === "string" ? p.unit : "pages" }
        : null,
    createdAt: v.created_at.toISOString(),
    retiredAt: v.retired_at ? v.retired_at.toISOString() : null,
  };
}

export async function getDocumentDto(tx: Tx, userId: string, documentId: string): Promise<DocumentDto | null> {
  const doc = await tx
    .selectFrom("documents")
    .select(["id", "display_name", "created_at", "updated_at"])
    .where("id", "=", documentId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  if (!doc) return null;
  const versions = await listVersions(tx, userId, documentId);
  const current = versions.find((v) => v.retiredAt === null) ?? null;
  return {
    id: doc.id,
    name: doc.display_name,
    createdAt: doc.created_at.toISOString(),
    updatedAt: doc.updated_at.toISOString(),
    current,
    versionCount: versions.length,
  };
}

export async function listVersions(tx: Tx, userId: string, documentId: string): Promise<VersionDto[]> {
  const rows = await tx
    .selectFrom("document_versions")
    .select(VERSION_COLS)
    .where("document_id", "=", documentId)
    .where("user_id", "=", userId)
    .orderBy("version_no", "desc")
    .execute();
  return rows.map(toVersionDto);
}

export async function listDocumentDtos(tx: Tx, userId: string): Promise<DocumentDto[]> {
  const docs = await tx
    .selectFrom("documents")
    .select(["id", "display_name", "created_at", "updated_at"])
    .where("user_id", "=", userId)
    .orderBy("updated_at", "desc")
    .execute();
  if (docs.length === 0) return [];

  const live = await tx
    .selectFrom("document_versions")
    .select([...VERSION_COLS, "document_id"])
    .where("user_id", "=", userId)
    .where("retired_at", "is", null)
    .execute();
  const counts = await tx
    .selectFrom("document_versions")
    .select(({ fn }) => ["document_id", fn.countAll<string>().as("n")])
    .where("user_id", "=", userId)
    .groupBy("document_id")
    .execute();

  const liveByDoc = new Map(live.map((v) => [v.document_id, toVersionDto(v)]));
  const countByDoc = new Map(counts.map((c) => [c.document_id, Number(c.n)]));
  return docs.map((d) => ({
    id: d.id,
    name: d.display_name,
    createdAt: d.created_at.toISOString(),
    updatedAt: d.updated_at.toISOString(),
    current: liveByDoc.get(d.id) ?? null,
    versionCount: countByDoc.get(d.id) ?? 0,
  }));
}

/** The document whose live version has exactly these bytes (per user only: never across users). */
export async function findLiveByHash(tx: Tx, userId: string, sha256: Buffer): Promise<string | null> {
  const row = await tx
    .selectFrom("document_versions")
    .select("document_id")
    .where("user_id", "=", userId)
    .where("sha256", "=", sha256)
    .where("retired_at", "is", null)
    .executeTakeFirst();
  return row?.document_id ?? null;
}

export async function findByNormalizedName(tx: Tx, userId: string, normalized: string): Promise<string | null> {
  const row = await tx
    .selectFrom("documents")
    .select("id")
    .where("user_id", "=", userId)
    .where("normalized_name", "=", normalized)
    .executeTakeFirst();
  return row?.id ?? null;
}

export async function countDocuments(tx: Tx, userId: string): Promise<number> {
  const row = await tx
    .selectFrom("documents")
    .select(({ fn }) => fn.countAll<string>().as("n"))
    .where("user_id", "=", userId)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

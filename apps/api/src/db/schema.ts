import type { ColumnType, Generated } from "kysely";

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type GeneratedTs = ColumnType<Date, Date | string | undefined, Date | string>;

export type VersionStatus = "queued" | "processing" | "ready" | "failed" | "unsupported";
export type ChunkKind = "text" | "table";
export type JobStatus = "queued" | "running" | "done" | "failed";
export type MessageStatus = "answered" | "not_found" | "redacted" | "error";

export interface UsersTable {
  id: string;
  email: string;
  password_hash: string;
  created_at: GeneratedTs;
}

export interface SessionsTable {
  id: Generated<string>;
  user_id: string;
  token_hash: Buffer;
  created_at: GeneratedTs;
  last_seen_at: GeneratedTs;
  expires_at: Timestamp;
  remember: Generated<boolean>;
  /** "Chrome on macOS"; see auth/device.ts. */
  device: string | null;
}

export interface DocumentsTable {
  id: Generated<string>;
  user_id: string;
  display_name: string;
  normalized_name: string;
  created_at: GeneratedTs;
  updated_at: GeneratedTs;
}

export interface DocumentVersionsTable {
  id: Generated<string>;
  user_id: string;
  document_id: string;
  version_no: number;
  original_filename: string;
  mime: string;
  size_bytes: ColumnType<string, number | string, number | string>;
  sha256: Buffer;
  blob_key: string | null;
  page_count: number | null;
  status: ColumnType<VersionStatus, VersionStatus | undefined, VersionStatus>;
  status_detail: string | null;
  progress: unknown | null;
  created_at: GeneratedTs;
  updated_at: GeneratedTs;
  retired_at: Date | null;
}

export interface ChunksTable {
  id: Generated<string>;
  user_id: string;
  version_id: string;
  ordinal: number;
  kind: ChunkKind;
  heading_path: string | null;
  page_start: number | null;
  page_end: number | null;
  page_spans: unknown | null;
  content: string;
  embed_text: string;
  token_count: number;
  // pgvector literal, e.g. "[0.1,0.2,...]"
  embedding: string | null;
  tsv: ColumnType<string, never, never>;
  tsv_simple: ColumnType<string, never, never>;
  created_at: GeneratedTs;
}

export interface IngestionJobsTable {
  id: Generated<string>;
  user_id: string;
  version_id: string;
  status: ColumnType<JobStatus, JobStatus | undefined, JobStatus>;
  attempts: ColumnType<number, number | undefined, number>;
  max_attempts: ColumnType<number, number | undefined, number>;
  run_after: GeneratedTs;
  locked_by: string | null;
  locked_at: Date | null;
  last_error: string | null;
  created_at: GeneratedTs;
  updated_at: GeneratedTs;
}

export interface BlobDeletionsTable {
  id: Generated<string>;
  blob_key: string;
  created_at: GeneratedTs;
}

export interface ConversationsTable {
  id: Generated<string>;
  user_id: string;
  title: ColumnType<string, string | undefined, string>;
  scope_document_ids: string[] | null;
  created_at: GeneratedTs;
  updated_at: GeneratedTs;
}

export interface MessagesTable {
  id: Generated<string>;
  user_id: string;
  conversation_id: string;
  role: "user" | "assistant";
  content: ColumnType<string, string | undefined, string>;
  status: ColumnType<MessageStatus, MessageStatus | undefined, MessageStatus>;
  meta: ColumnType<Record<string, unknown>, Record<string, unknown> | undefined, Record<string, unknown>>;
  created_at: GeneratedTs;
}

export interface MessageClaimsTable {
  id: Generated<string>;
  user_id: string;
  message_id: string;
  ordinal: number;
  text: string;
}

export interface ClaimCitationsTable {
  id: Generated<string>;
  user_id: string;
  claim_id: string;
  document_id: string;
  version_id: string;
  chunk_id: string | null;
  doc_name: string;
  version_no: number;
  page: number | null;
  section: string | null;
  quote: string;
  created_at: GeneratedTs;
}

export interface Database {
  users: UsersTable;
  sessions: SessionsTable;
  documents: DocumentsTable;
  document_versions: DocumentVersionsTable;
  chunks: ChunksTable;
  ingestion_jobs: IngestionJobsTable;
  blob_deletions: BlobDeletionsTable;
  conversations: ConversationsTable;
  messages: MessagesTable;
  message_claims: MessageClaimsTable;
  claim_citations: ClaimCitationsTable;
  llm_usage: LlmUsageTable;
}

export interface LlmUsageTable {
  user_id: string;
  day: ColumnType<Date, string, string>;
  input_tokens: ColumnType<string, number | undefined, number>;
  output_tokens: ColumnType<string, number | undefined, number>;
}

/** Every table that holds tenant data and is protected by RLS. Used by isolation and deletion tests. */
export const TENANT_TABLES = [
  "users",
  "sessions",
  "documents",
  "document_versions",
  "chunks",
  "conversations",
  "messages",
  "message_claims",
  "claim_citations",
  "llm_usage",
] as const;

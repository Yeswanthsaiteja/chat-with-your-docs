import { sql } from "kysely";
import type { Tx } from "../db/client.js";
import { toVectorLiteral, type Embedder } from "../embed/embedder.js";
import type { PageSpan } from "../ingest/chunker.js";

export interface RetrievedChunk {
  id: string;
  versionId: string;
  documentId: string;
  docName: string;
  versionNo: number;
  ordinal: number;
  kind: "text" | "table";
  headingPath: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  pageSpans: PageSpan[] | null;
  content: string;
  /** Cosine similarity to the query (null if only the lexical arm found it). */
  cosine: number | null;
  /** 1-based ranks in each arm (null = not in that arm's candidates). */
  vecRank: number | null;
  lexRank: number | null;
  score: number;
  /** Added because it continues a retrieved table, not because it matched. */
  stitched: boolean;
  /** Pinned because it defines the term a definition question asks about (D44). */
  definition: boolean;
}

export type GateReason = "vector" | "lexical_all_terms" | "lexical_codes" | "lexical_acronyms" | null;

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  gate: { passed: boolean; reason: GateReason; maxCosine: number | null };
}

export interface RetrievalOptions {
  candidates: number;
  topK: number;
  rrfK: number;
  minCosine: number;
  /** Restrict to these documents (their current ready version). Undefined = all of the user's documents. */
  documentIds?: string[];
  /** Max neighbouring parts of a split table to add. */
  maxStitched?: number;
}

/** Word tokens only (letters/digits), so the OR tsquery we build can't contain query syntax. */
export function orQueryText(q: string): string {
  return (q.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 32).join(" | ");
}

/**
 * Tokens that must match exactly: anything with a digit (figures, dates, clause
 * numbers like 4.2(b), codes like SKU-0042). Postgres splits "1,250,000" into
 * 1/250/000, so each becomes a phrase query (adjacent, in order).
 */
export function exactTokens(q: string): string[] {
  const out = new Set<string>();
  for (const raw of q.normalize("NFKC").split(/\s+/)) {
    const t = raw.replace(/^[^\p{L}\p{N}$€£(]+|[^\p{L}\p{N})%]+$/gu, "");
    if (/\d/.test(t) && t.length <= 40) out.add(t);
  }
  return [...out].slice(0, 8);
}

/**
 * All-caps terms in the question (LTIF, EBITDA, HR), joined for an AND match. An
 * acronym is about as distinctive as a question term gets, so a chunk containing
 * every one of them is enough to open the gate, even when the question's other
 * words aren't in the document: "What does LTIF measure?" against the glossary line
 * "LTIF: lost-time injuries per million hours worked" (D38). Tokens with digits are
 * codes (exactTokens), not acronyms. English stop words ("US") drop out in SQL.
 */
export function acronyms(q: string): string {
  return acronymList(q).join(" ");
}

/**
 * The same acronyms as a list. In SQL each one must appear in a chunk *in capitals*
 * (D45): Postgres's English search drops IT, OR, AS as stop words and stores US as the
 * pronoun "us", so the index alone can't tell "the IT desk" from "it is". Tokens are
 * [A-Z]{2,10}, so they're safe inside the word-boundary regex.
 */
export function acronymList(q: string): string[] {
  const out = new Set<string>();
  for (const raw of q.normalize("NFKC").split(/\s+/)) {
    if (/\d/.test(raw)) continue; // a code like SKU-0137, not an acronym
    const t = raw.replace(/^[^\p{L}]+|(?:['’]s)?[^\p{L}]*$/gu, "");
    if (/^[A-Z]{2,10}$/.test(t)) out.add(t);
  }
  return [...out].slice(0, 8);
}

/**
 * The term a definition question asks about, or null. Only clear definition phrasings count
 * ("How does the report define X?", "What does X mean?", "definition of X", "What is a X?"),
 * so ordinary questions never take the definition path. "What is the revenue?" is not one:
 * "what is" only counts with no article or with a/an, and for a term of at most three words.
 */
export function definitionTerm(q: string): string | null {
  const s = q.normalize("NFKC").trim().replace(/[?.!\s]+$/u, "");
  const term = String.raw`["“'‘]?([\p{L}\p{N}][\p{L}\p{N}'’\- ]{0,40}?)["”'’]?`;
  const patterns = [
    new RegExp(String.raw`\bdefin(?:e|es|ed|ition of|ition for)\s+(?:the\s+)?(?:terms?\s+)?${term}$`, "iu"),
    new RegExp(String.raw`\bwhat\s+(?:does|do)\s+(?:the\s+term\s+)?${term}\s+(?:mean|stand for|refer to)\b`, "iu"),
    new RegExp(String.raw`\b(?:what is meant by|meaning of|what counts as)\s+(?:an?\s+|the\s+)?${term}$`, "iu"),
    new RegExp(String.raw`^what\s+(?:is|are)\s+(?:an?\s+)?${term}$`, "iu"),
  ];
  for (const re of patterns) {
    const m = re.exec(s);
    const t = m?.[1]?.trim();
    if (!t) continue;
    const words = t.split(/\s+/);
    if (words.length > 4) continue;
    // "What is the ..." / "What is your ..." are ordinary questions, not definitions.
    if (re === patterns[3] && (words.length > 3 || /^(the|your|our|my|their|this|that|it)$/i.test(words[0]!))) continue;
    return t;
  }
  return null;
}

/**
 * A POSIX regex (for Postgres `~*`) matching a sentence or line that defines `term`:
 * "Utilisation: the share…", "Day rate means…", "LTIF is defined as…", "Off-hire refers to…".
 * The term is escaped, so the pattern's shape is fixed whatever the question says.
 */
export function definitionPattern(term: string): string {
  const esc = term
    .split(/\s+/)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  return String.raw`(^|\n|[.!?]\s+)[*_"“]*` + esc + String.raw`[*_"”]*\s*(:|—|–| - |\s(means|is defined as|refers to|is the|are the)\s)`;
}

/**
 * The OR query over the question's words that are not part of a figure or code. The
 * "every code matches" gate rule needs one of THESE words to match too: otherwise
 * "Who won the 2018 World Cup?" passed on any document that mentions 2018, because
 * the code also counted as its own supporting word (eval O03).
 */
export function wordsOutsideCodes(q: string): string {
  return orQueryText(
    q
      .normalize("NFKC")
      .split(/\s+/)
      .filter((t) => !/\d/.test(t))
      .join(" "),
  );
}

/**
 * Hybrid retrieval in one round trip, inside the caller's withUser transaction
 * (RLS applies; user_id and the live-version filter are also explicit).
 *  - vector arm: top-N by cosine over bge embeddings (HNSW, iterative scan so filtering doesn't starve it);
 *  - lexical arm: top-N by ts_rank_cd over an OR of the query's words (english stemming)
 *    plus exact phrase matches of figures/codes ('simple' config on the raw content);
 *  - Reciprocal Rank Fusion: score = Σ 1/(k + rank).
 * RRF scores are relative, so the relevance gate uses absolute signals instead:
 * best cosine ≥ τ, or a chunk containing every content word of the question
 * (≥ 2 words), or every exact figure/code plus one of the question's other words
 * (a question that is only codes, like "And in Q4?", needs the codes alone),
 * or a chunk containing every acronym in the question.
 */
export async function retrieve(
  tx: Tx,
  userId: string,
  query: string,
  embedder: Embedder,
  opts: RetrievalOptions,
): Promise<RetrievalResult> {
  const qvec = toVectorLiteral(await embedder.embedQuery(query));
  const acronymTerms = acronymList(query);
  // Acronyms leave the case-insensitive OR query: there "US" would match the pronoun "us" in
  // every chunk. They're matched in capitals through the acros CTE instead (D45).
  const orText = orQueryText(acronymTerms.length ? query.replace(new RegExp(String.raw`\b(?:${acronymTerms.join("|")})\b`, "g"), " ") : query);
  const codes = exactTokens(query);
  const otherText = wordsOutsideCodes(query);
  const defTerm = definitionTerm(query);
  const defPattern = defTerm ? definitionPattern(defTerm) : null;
  const docFilter = opts.documentIds ? sql`and v.document_id = any(${opts.documentIds}::uuid[])` : sql``;

  // Filtered HNSW: keep scanning the graph until enough rows pass the filter.
  await sql`set local hnsw.iterative_scan = relaxed_order`.execute(tx);
  await sql`set local hnsw.ef_search = ${sql.lit(Math.max(100, opts.candidates * 2))}`.execute(tx);

  const rows = await sql<{
    id: string;
    cosine: number | null;
    vec_rank: number | null;
    lex_rank: number | null;
    score: number;
    definition: boolean;
    max_cosine: number | null;
    any_all_terms: boolean;
    any_all_codes: boolean;
    any_all_acronyms: boolean;
    en_nodes: number;
    version_id: string;
    document_id: string;
    doc_name: string;
    version_no: number;
    ordinal: number;
    kind: "text" | "table";
    heading_path: string | null;
    page_start: number | null;
    page_end: number | null;
    page_spans: PageSpan[] | null;
    content: string;
  }>`
    with q as (
      select ${qvec}::vector as v,
             to_tsquery('english', ${orText}) as any_en,
             plainto_tsquery('english', ${query}) as all_en,
             -- Empty when the question has no words besides its codes (or only stop words): numnode = 0.
             to_tsquery('english', ${otherText}) as other_en,
             plainto_tsquery('english', ${defTerm ?? ""}) as def_en
    ),
    codes as (select phraseto_tsquery('simple', t) as cq from unnest(${codes}::text[]) as t),
    -- Acronyms (D38, D45): found through the 'simple' index, then confirmed in capitals.
    acros as (
      select plainto_tsquery('simple', t) as aq, '\\m' || t || '\\M' as re
      from unnest(${acronymTerms}::text[]) as t
    ),
    live as (
      select v.id from document_versions v
      where v.user_id = ${userId} and v.retired_at is null and v.status = 'ready' ${docFilter}
    ),
    vec as materialized (
      select c.id, c.embedding <=> q.v as dist
      from chunks c, q
      where c.user_id = ${userId} and c.embedding is not null and c.version_id in (select id from live)
      order by c.embedding <=> q.v
      limit ${opts.candidates}
    ),
    lex as materialized (
      select c.id,
             ts_rank_cd(c.tsv, q.any_en) + (select count(*) from codes where c.tsv_simple @@ codes.cq)
               + (select count(*) from acros where c.tsv_simple @@ acros.aq and c.content ~ acros.re) as lr,
             (numnode(q.all_en) > 0 and c.tsv @@ q.all_en) as all_terms,
             (exists (select 1 from codes)
               and not exists (select 1 from codes where not c.tsv_simple @@ codes.cq)
               and (numnode(q.other_en) = 0 or c.tsv @@ q.other_en)) as all_codes,
             (exists (select 1 from acros)
               and not exists (select 1 from acros where not (c.tsv_simple @@ acros.aq and c.content ~ acros.re))) as all_acronyms
      from chunks c, q
      where c.user_id = ${userId} and c.version_id in (select id from live)
        and (c.tsv @@ q.any_en or exists (select 1 from codes where c.tsv_simple @@ codes.cq)
             or exists (select 1 from acros where c.tsv_simple @@ acros.aq and c.content ~ acros.re))
      order by lr desc
      limit ${opts.candidates}
    ),
    -- Definition questions (D44): chunks that define the term are pinned to the top, at most 2.
    -- A glossary line loses to dozens of table chunks that merely name the term in a header.
    -- The index finds chunks with the term; the regex keeps only those that define it.
    defs as materialized (
      select c.id, row_number() over (order by ts_rank_cd(c.tsv, q.def_en) desc, c.ordinal) as r
      from chunks c, q
      where ${defPattern}::text is not null and numnode(q.def_en) > 0
        and c.user_id = ${userId} and c.version_id in (select id from live)
        and c.tsv @@ q.def_en and c.content ~* ${defPattern}::text
      limit 2
    ),
    rv as (select id, dist, row_number() over (order by dist) as r from vec),
    rl as (select id, all_terms, all_codes, all_acronyms, row_number() over (order by lr desc) as r from lex),
    -- Exact arm (D47): chunks holding every acronym, or every figure/code, of the question (the
    -- signals the gate trusts) get their own ranked list, so one distinctive exact match isn't
    -- outvoted by dozens of chunks that are merely similar in both other arms.
    rx as (select id, row_number() over (order by lr desc) as r from lex where all_codes or all_acronyms),
    fused as (
      select coalesce(rv.id, rl.id, d.id) as id,
             1 - rv.dist as cosine,
             rv.r as vec_rank,
             rl.r as lex_rank,
             d.id is not null as definition,
             coalesce(1.0 / (${opts.rrfK} + rv.r), 0) + coalesce(1.0 / (${opts.rrfK} + rl.r), 0)
               + coalesce(1.0 / (${opts.rrfK} + rx.r), 0)
               + case when d.id is not null then 10 - d.r else 0 end as score,
             max(1 - rv.dist) over () as max_cosine,
             coalesce(bool_or(rl.all_terms) over (), false) as any_all_terms,
             coalesce(bool_or(rl.all_codes) over (), false) as any_all_codes,
             coalesce(bool_or(rl.all_acronyms) over (), false) as any_all_acronyms
      from rv full outer join rl on rv.id = rl.id
      full outer join defs d on d.id = coalesce(rv.id, rl.id)
      left join rx on rx.id = rl.id
    ),
    -- Reserved slot (D52): the vector arm's best match always gets one of the topK places.
    -- RRF rewards chunks that do well in both arms, so a table of figures, which is often the
    -- best semantic match but scores low on words spread across hundreds of chunks, could be
    -- outvoted by chunks ranked 20th+ in meaning. Only when topK leaves room for it (>= 4).
    -- At most 2 parts of one split table (D53). Every part repeats the table's caption and header, so
    -- a table whose header matches the question ("housing units … under construction") would fill
    -- all the places with its parts and crowd out the one sentence that answers it. Neighbouring
    -- parts are still added after ranking (stitching). Parts of a table share the text up to the
    -- header's "| ---" line.
    parts as (
      select f.*,
             row_number() over (
               partition by case when c.kind = 'table' then c.version_id::text || md5(split_part(c.content, '| ---', 1)) else f.id::text end
               order by f.score desc, f.vec_rank nulls last
             ) as tr
      from fused f
      join chunks c on c.id = f.id and c.user_id = ${userId}
    ),
    ranked as (select p.*, row_number() over (order by p.score desc, p.vec_rank nulls last) as sr from parts p where p.tr <= 2 or p.vec_rank = 1),
    kept as (
      select * from ranked
      where sr < ${opts.topK}
         or (${opts.topK} >= 4 and vec_rank = 1)
         or (sr = ${opts.topK} and not (${opts.topK} >= 4 and exists (select 1 from ranked where vec_rank = 1 and sr > ${opts.topK})))
    )
    select f.id, f.cosine::float8 as cosine, f.vec_rank::int as vec_rank, f.lex_rank::int as lex_rank,
           f.score::float8 as score, f.definition, f.max_cosine::float8 as max_cosine, f.any_all_terms, f.any_all_codes, f.any_all_acronyms,
           (select numnode(all_en) from q)::int as en_nodes,
           c.version_id, v.document_id, d.display_name as doc_name, v.version_no, c.ordinal, c.kind,
           c.heading_path, c.page_start, c.page_end, c.page_spans, c.content
    from kept f
    join chunks c on c.id = f.id and c.user_id = ${userId}
    join document_versions v on v.id = c.version_id and v.user_id = ${userId}
    join documents d on d.id = v.document_id and d.user_id = ${userId}
    order by f.sr
  `.execute(tx);

  const r0 = rows.rows[0];
  const maxCosine = r0?.max_cosine ?? null;
  // numnode counts operators too: n terms joined by & have 2n-1 nodes, so >= 3 means >= 2 content words.
  const reason: GateReason = !r0
    ? null
    : maxCosine !== null && maxCosine >= opts.minCosine
      ? "vector"
      : r0.any_all_terms && r0.en_nodes >= 3
        ? "lexical_all_terms"
        : r0.any_all_codes
          ? "lexical_codes"
          : r0.any_all_acronyms
            ? "lexical_acronyms"
            : null;

  const chunks: RetrievedChunk[] = rows.rows.map((r) => ({
    id: r.id,
    versionId: r.version_id,
    documentId: r.document_id,
    docName: r.doc_name,
    versionNo: r.version_no,
    ordinal: r.ordinal,
    kind: r.kind,
    headingPath: r.heading_path,
    pageStart: r.page_start,
    pageEnd: r.page_end,
    pageSpans: r.page_spans,
    content: r.content,
    cosine: r.cosine,
    vecRank: r.vec_rank,
    lexRank: r.lex_rank,
    score: r.score,
    stitched: false,
    definition: r.definition,
  }));

  if (reason) chunks.push(...(await stitchTableParts(tx, userId, chunks, opts.maxStitched ?? 3)));
  return { chunks: reason ? chunks : [], gate: { passed: reason !== null, reason, maxCosine } };
}

/** The markdown header (caption + header row + separator) a split table repeats in every part. */
export function tableHeader(content: string): string | null {
  const lines = content.split("\n");
  const sep = lines.findIndex((l) => /^\|( --- \|)+$/.test(l));
  return sep > 0 ? lines.slice(0, sep + 1).join("\n") : null;
}

/**
 * A question about a big table often matches one part of it (say rows 1-40)
 * while the answer needs the neighbouring part. Add adjacent parts of the same
 * table (same version, adjacent ordinal, same repeated header).
 */
async function stitchTableParts(tx: Tx, userId: string, hits: RetrievedChunk[], max: number): Promise<RetrievedChunk[]> {
  const tables = hits.filter((h) => h.kind === "table" && tableHeader(h.content));
  if (tables.length === 0 || max <= 0) return [];
  const have = new Set(hits.map((h) => `${h.versionId}:${h.ordinal}`));
  const wanted = tables.flatMap((t) => [t.ordinal - 1, t.ordinal + 1].map((o) => ({ t, o }))).filter(({ t, o }) => !have.has(`${t.versionId}:${o}`));
  if (wanted.length === 0) return [];

  const rows = await tx
    .selectFrom("chunks as c")
    .innerJoin("document_versions as v", (j) => j.onRef("v.id", "=", "c.version_id").onRef("v.user_id", "=", "c.user_id"))
    .innerJoin("documents as d", (j) => j.onRef("d.id", "=", "v.document_id").onRef("d.user_id", "=", "v.user_id"))
    .select([
      "c.id", "c.version_id", "c.ordinal", "c.kind", "c.heading_path", "c.page_start", "c.page_end", "c.page_spans", "c.content",
      "v.document_id", "v.version_no", "d.display_name",
    ])
    .where("c.user_id", "=", userId)
    .where("c.kind", "=", "table")
    .where("v.retired_at", "is", null)
    .where((eb) => eb.or(wanted.map(({ t, o }) => eb.and([eb("c.version_id", "=", t.versionId), eb("c.ordinal", "=", o)]))))
    .execute();

  const out: RetrievedChunk[] = [];
  for (const { t, o } of wanted) {
    if (out.length >= max) break;
    const r = rows.find((x) => x.version_id === t.versionId && x.ordinal === o);
    if (!r || tableHeader(r.content) !== tableHeader(t.content) || have.has(`${r.version_id}:${o}`)) continue;
    have.add(`${r.version_id}:${o}`);
    out.push({
      id: r.id,
      versionId: r.version_id,
      documentId: r.document_id,
      docName: r.display_name,
      versionNo: r.version_no,
      ordinal: r.ordinal,
      kind: "table",
      headingPath: r.heading_path,
      pageStart: r.page_start,
      pageEnd: r.page_end,
      pageSpans: r.page_spans as PageSpan[] | null,
      content: r.content,
      cosine: null,
      vecRank: null,
      lexRank: null,
      score: 0,
      stitched: true,
      definition: false,
    });
  }
  return out;
}

import { pageForOffset } from "../ingest/chunker.js";
import type { RetrievedChunk } from "../retrieval/search.js";
import type { ModelAnswer } from "./model.js";

/**
 * Normalised text plus, for every normalised character, the index of the
 * original character it came from. Normalisation forgives only presentation
 * differences a faithful quote can have:
 *  - Unicode compatibility forms (NFKC: ligatures, fullwidth, nbsp);
 *  - curly vs straight quotes, dash/hyphen variants;
 *  - any run of whitespace (line breaks in PDFs) = one space;
 *  - spacing around table pipes, and escaped pipes in markdown tables.
 * It never forgives different words, numbers, or case.
 */
export interface Normalized {
  text: string;
  map: number[];
}

const QUOTES: Record<string, string> = {
  "‘": "'", "’": "'", "‚": "'", "‛": "'", "′": "'", "`": "'",
  "“": '"', "”": '"', "„": '"', "‟": '"', "″": '"', "«": '"', "»": '"',
};
const DASH_RE = /[‐-―−﹘﹣－]/;

export function normalize(input: string): Normalized {
  const out: string[] = [];
  const map: number[] = [];
  let pendingSpace = -1; // original index of a whitespace run not yet emitted
  let afterPipe = false;

  const emit = (ch: string, at: number) => {
    if (ch === "|") {
      pendingSpace = -1; // no space before a pipe
      afterPipe = true;
      out.push("|");
      map.push(at);
      return;
    }
    if (pendingSpace >= 0 && !afterPipe && out.length > 0) {
      out.push(" ");
      map.push(pendingSpace);
    }
    pendingSpace = -1;
    afterPipe = false;
    out.push(ch);
    map.push(at);
  };

  let i = 0;
  for (const cp of input) {
    const at = i;
    i += cp.length;
    if (cp === "\\" && input[i] === "|") continue; // "\|" in a markdown cell is a literal pipe
    for (let ch of cp.normalize("NFKC")) {
      if (/\s/.test(ch)) {
        if (pendingSpace < 0) pendingSpace = at;
        continue;
      }
      ch = QUOTES[ch] ?? (DASH_RE.test(ch) ? "-" : ch);
      emit(ch, at);
    }
  }
  return { text: out.join(""), map };
}

/** Too short to prove anything ("yes", "the", "12"). */
export function isMeaningfulQuote(normQuote: string): boolean {
  const words = normQuote.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
  return words >= 3 || normQuote.replace(/\s/g, "").length >= 15;
}

const WORD = /[\p{L}\p{N}]/u;
/** First match that doesn't start or end inside a word ("urope" must not match "Europe"). */
function findAtWordBoundaries(hay: string, needle: string): number {
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const startsMidWord = WORD.test(needle[0]!) && at > 0 && WORD.test(hay[at - 1]!);
    const end = at + needle.length;
    const endsMidWord = WORD.test(needle[needle.length - 1]!) && end < hay.length && WORD.test(hay[end]!);
    if (!startsMidWord && !endsMidWord) return at;
  }
  return -1;
}

export interface VerifiedCitation {
  chunk: RetrievedChunk;
  /** The exact text of the chunk that the quote matched (not the model's spelling). */
  quote: string;
  start: number;
  end: number;
  page: number | null;
}

export interface VerifiedClaim {
  text: string;
  citations: VerifiedCitation[];
}

export interface VerificationResult {
  status: "answered" | "not_found";
  claims: VerifiedClaim[];
  /** Claims the model made that had no verifiable citation. */
  dropped: number;
  /** Individual citations rejected (unknown passage id, fabricated or trivial quote). */
  rejectedCitations: number;
}

const MAX_CLAIMS = 25;
const MAX_CITATIONS_PER_CLAIM = 5;
const MAX_CLAIM_CHARS = 1500;
const MAX_QUOTE_CHARS = 2000;

/**
 * Keeps only claims with at least one citation whose passage was retrieved for
 * THIS request (`passages` is the per-request alias map, built from an RLS-scoped
 * query) and whose quote is a verbatim (normalised) substring of that passage.
 */
// Things in a statement that could carry data out or lure a click: URLs, data/script schemes, markdown
// images/links, and bare domains with ANY top-level domain (attackers aren't limited to .com).
const LINKISH = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|\b(?:data|javascript|vbscript|file|mailto):|!\[|\]\()\S*|\b[a-z0-9][a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\b\S*/gi;
// Not links: file names people cite ("handbook.md") and dotted abbreviations are excluded below.
const FILE_EXT = /\.(?:pdf|docx?|md|markdown|txt|xlsx?|csv|pptx?|json|png|jpe?g)$/i;

/**
 * A statement may only contain a URL or link-like text if that exact text is in one
 * of its verified quotes (i.e. the document really says it). Otherwise an injected
 * instruction could make the model write "see https://evil.example/?q=<secret>" as
 * an otherwise well-cited statement. Rendering is plain text anyway (D24); this
 * keeps the link from being shown at all.
 */
export function linksAreQuoted(text: string, citations: { quote: string }[]): boolean {
  const found = normalize(text)
    .text.match(LINKISH)
    ?.filter((m) => !(FILE_EXT.test(m.replace(/[.,;:!?)\]]+$/, "")) && !/[/:?=@]/.test(m)));
  if (!found || found.length === 0) return true;
  const quoted = citations.map((c) => normalize(c.quote).text.toLowerCase());
  return found.every((m) => {
    const token = m.toLowerCase().replace(/[.,;:!?)\]]+$/, "");
    return quoted.some((q) => q.includes(token));
  });
}

export function verifyAnswer(answer: ModelAnswer, passages: Map<string, RetrievedChunk>): VerificationResult {
  if (answer.status === "not_found") return { status: "not_found", claims: [], dropped: 0, rejectedCitations: 0 };

  const normCache = new Map<string, Normalized>();
  const normOf = (c: RetrievedChunk) => {
    let n = normCache.get(c.id);
    if (!n) normCache.set(c.id, (n = normalize(c.content)));
    return n;
  };

  const claims: VerifiedClaim[] = [];
  let dropped = 0;
  let rejected = 0;

  for (const claim of answer.claims.slice(0, MAX_CLAIMS)) {
    const text = claim.text.replace(/\s+/g, " ").trim().slice(0, MAX_CLAIM_CHARS);
    const verified: VerifiedCitation[] = [];
    const seen = new Set<string>();

    for (const cit of claim.citations.slice(0, MAX_CITATIONS_PER_CLAIM)) {
      const chunk = passages.get(cit.passage_id.trim());
      const q = normalize(cit.quote.slice(0, MAX_QUOTE_CHARS)).text.replace(/^\|+|\|+$/g, "");
      if (!chunk || !q || !isMeaningfulQuote(q)) {
        rejected++;
        continue;
      }
      const n = normOf(chunk);
      const at = findAtWordBoundaries(n.text, q);
      if (at < 0) {
        rejected++;
        continue;
      }
      const start = n.map[at]!;
      const lastOrig = n.map[at + q.length - 1]!;
      const end = lastOrig + String.fromCodePoint(chunk.content.codePointAt(lastOrig)!).length;
      const key = `${chunk.id}:${start}:${end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      verified.push({ chunk, quote: chunk.content.slice(start, end), start, end, page: pageForOffset(chunk.pageSpans, start) });
    }

    if (text && verified.length > 0 && linksAreQuoted(text, verified)) claims.push({ text, citations: verified });
    else dropped++;
  }
  dropped += Math.max(0, answer.claims.length - MAX_CLAIMS);

  return { status: claims.length > 0 ? "answered" : "not_found", claims, dropped, rejectedCitations: rejected };
}

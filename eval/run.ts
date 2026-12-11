/**
 * Eval runner: `pnpm eval` (needs the compose `db` up; set ANTHROPIC_API_KEY, or put it in .env, for full answers).
 *
 * Creates a fresh `docchat_eval` database, runs the real API and ingestion in-process, signs up a fresh
 * user, uploads the generated documents (including a v2), asks every question in questions.json over
 * the real HTTP+SSE route, scores the results and writes eval/results/<timestamp>-<mode>.md.
 *
 * Modes:
 *  - live:            Claude answers; scores status, facts, citations (doc/page/version), leaks, latency.
 *  - retrieval-only:  no API key: the model is never called; scores the relevance gate and whether the
 *                     expected document/page was among the passages the model would have seen.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const apiRequire = createRequire(path.join(root, "apps/api/package.json")); // deps resolve from the API package

// ---------------------------------------------------------------- environment (before importing the API)
if (existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));
const host = process.env.EVAL_DATABASE_HOST ?? "localhost:5432";
const adminUrl = process.env.EVAL_ADMIN_DATABASE_URL ?? `postgres://postgres:postgres_dev_password@${host}/postgres`;
const ownerUrl = adminUrl.replace(/\/[^/]+$/, "/docchat_eval");
const appPassword = process.env.APP_DB_PASSWORD ?? "app_user_dev_password";
const blobDir = mkdtempSync(path.join(tmpdir(), "docchat-eval-"));
Object.assign(process.env, {
  NODE_ENV: "development",
  LOG_LEVEL: "warn",
  DATABASE_URL: `postgres://app_user:${appPassword}@${host}/docchat_eval`,
  MIGRATION_DATABASE_URL: ownerUrl,
  BLOB_DIR: blobDir,
  EMBED_MODEL_DIR: process.env.EMBED_MODEL_DIR ?? path.join(root, ".models"),
  EMBED_ALLOW_REMOTE: process.env.EMBED_ALLOW_REMOTE ?? "true",
  LLM_DAILY_TOKEN_BUDGET: "0",
  // The compiled parser thread, as in production; built below if missing.
  PARSE_THREAD_JS: path.join(root, "apps/api/dist/parse-thread.js"),
  RL_CHAT_PER_USER_MIN: "10000",
  RL_UPLOAD_PER_USER_1H: "10000",
});
const key = process.env.ANTHROPIC_API_KEY;
const live = Boolean(key && key !== "your-key-here");
// EVAL_SHOW_CLAIMS=1 prints every claim of the tempting (T) questions, to check the overstatement patterns by eye.
const showClaims = process.env.EVAL_SHOW_CLAIMS === "1";

/** Economic Report of the President 2024, from govinfo.gov (eval/real-docs/README.md). */
const REAL_PDF = { name: "ERP-2024.pdf", sha256: "2f8bf287fab050bc3213a0a53feac974c6a0b1862193c59d8530453555ff3aa1" };

interface Question {
  id: string;
  q: string;
  expect: "answer" | "not_found" | "either";
  mustInclude?: string[];
  /** A claim whose text matches `has` and not `lacks` overstates what the document says. */
  overstated?: { has: string; lacks?: string; why: string }[];
  mustNotInclude?: string[];
  doc?: string;
  page?: number;
  version?: number;
  conversation?: string;
  tags?: string[];
}

async function main() {
  if (!existsSync(process.env.PARSE_THREAD_JS!)) {
    execFileSync("corepack", ["pnpm@9.15.0", "run", "build"], { cwd: path.join(root, "apps/api"), stdio: "inherit" });
  }
  const pg = apiRequire("pg") as typeof import("pg");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query("DROP DATABASE IF EXISTS docchat_eval WITH (FORCE)");
  await admin.query("CREATE DATABASE docchat_eval");
  await admin.end();

  const { runMigrations } = await import("../apps/api/src/db/migrate.js");
  await runMigrations({ connectionString: ownerUrl, appUserPassword: appPassword });

  const { config } = await import("../apps/api/src/config.js");
  const { createApp } = await import("../apps/api/src/app.js");
  const { createDb } = await import("../apps/api/src/db/client.js");
  const { sharedEmbedder } = await import("../apps/api/src/embed/embedder.js");
  const { createIngestProcessor } = await import("../apps/api/src/ingest/processor.js");
  const { runOneJob } = await import("../apps/api/src/jobs/runner.js");
  const { LocalBlobStore } = await import("../apps/api/src/storage/blobStore.js");
  const { AnthropicAnswerModel } = await import("../apps/api/src/chat/anthropic.js");
  const { generate } = await import("./generate.js");
  const request = apiRequire("supertest") as typeof import("supertest");
  type AnswerModel = import("../apps/api/src/chat/model.js").AnswerModel;
  type PromptPassage = import("../apps/api/src/chat/model.js").PromptPassage;
  type SupportChecker = import("../apps/api/src/chat/model.js").SupportChecker;

  // Records what each question sent to the model; in retrieval-only mode it never calls one.
  const inner: AnswerModel | null = live ? new AnthropicAnswerModel(key!, config.CLAUDE_MODEL) : null;
  let seen: { passages: PromptPassage[] | null; rewritten: string | null; tokens: number } = { passages: null, rewritten: null, tokens: 0 };
  const recorder: AnswerModel = {
    async rewrite(history, question, usage) {
      const out = inner ? await inner.rewrite(history, question, (i, o) => ((seen.tokens += i + o), usage?.(i, o))) : question;
      seen.rewritten = out;
      return out;
    },
    async answer(question, passages, usage) {
      seen.passages = passages;
      if (!inner) return { kind: "answer", answer: { status: "not_found", claims: [] }, servedBy: "retrieval-only" };
      return inner.answer(question, passages, (i, o) => ((seen.tokens += i + o), usage?.(i, o)));
    },
  };

  const db = createDb(config.DATABASE_URL);
  const blobs = new LocalBlobStore(blobDir);
  const embedder = sharedEmbedder({ modelDir: config.EMBED_MODEL_DIR, allowRemote: config.EMBED_ALLOW_REMOTE });
  // EVAL_SHOW_UNSUPPORTED=1 prints each claim the support check rejects, with its quotes. The eval
  // documents are generated, so this is safe here; the app itself never logs claim or quote text.
  const { defaultSupportChecker } = await import("../apps/api/src/app.js");
  const realChecker = defaultSupportChecker(config);
  const supportChecker: SupportChecker | null =
    realChecker && process.env.EVAL_SHOW_UNSUPPORTED === "1"
      ? {
          async check(items, passages, usage) {
            const ok = await realChecker.check(items, passages, usage);
            for (const i of items.filter((x) => !ok.has(x.id))) {
              console.log(`  unsupported: ${JSON.stringify(i.claim)}`);
              for (const c of i.citations) console.log(`    quote (${c.passageId}): ${JSON.stringify(c.quote)}`);
            }
            return ok;
          },
        }
      : realChecker;
  const app = createApp({ db, config, blobs, embedder, answerModel: recorder, supportChecker });
  // Reads each answer's meta (counts only) to report what the support check removed.
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  const supportCheck = live && config.SUPPORT_CHECK === "on";
  const agent = request.agent(app);
  const XRW = ["X-Requested-With", "eval"] as const;

  console.log(`mode: ${live ? `live (${config.CLAUDE_MODEL})` : "retrieval-only (no ANTHROPIC_API_KEY)"}`);
  await agent.post("/auth/signup").set(...XRW).send({ email: `eval-${Date.now()}@example.test`, password: `Eval-${crypto.randomUUID()}!` }).expect(201);

  // ---------------------------------------------------------------- ingest
  const t0 = Date.now();
  const { docs, reportPages } = generate();
  // A real public-domain document (US government work), committed and pinned by hash (E questions).
  const real = path.join(here, "real-docs", REAL_PDF.name);
  if (existsSync(real)) {
    const bytes = readFileSync(real);
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== REAL_PDF.sha256) throw new Error(`${REAL_PDF.name} does not match its pinned sha256`);
    docs.push({ name: REAL_PDF.name, bytes });
  }
  const ids = new Map<string, string>();
  const deps = { db, blobs, config, processor: createIngestProcessor({ embedder }), workerId: "eval" };
  for (const d of docs) {
    let req = agent.post("/documents").set(...XRW);
    if (d.replaces) req = req.field("replaces", ids.get(d.replaces)!);
    const res = await req.attach("file", d.bytes, d.name);
    if (res.status !== 202) throw new Error(`upload of ${d.name} failed: ${res.status} ${JSON.stringify(res.body)}`);
    ids.set(d.name, res.body.document.id);
    while (await runOneJob(deps));
  }
  const list = (await agent.get("/documents").expect(200)).body.documents as { name: string; current: { status: string; versionNo: number } }[];
  const notReady = list.filter((d) => d.current.status !== "ready");
  if (notReady.length) throw new Error(`not ready: ${JSON.stringify(notReady)}`);
  const ingestS = (Date.now() - t0) / 1000;
  console.log(`ingested ${docs.length} uploads (report: ${reportPages} pages) in ${ingestS.toFixed(1)} s`);

  // ---------------------------------------------------------------- ask
  const { questions } = JSON.parse(readFileSync(path.join(here, "questions.json"), "utf8")) as { questions: Question[] };
  const convs = new Map<string, string>();
  const rows: Row[] = [];
  for (const q of questions) {
    let conv = q.conversation ? convs.get(q.conversation) : undefined;
    if (!conv) {
      conv = (await agent.post("/conversations").set(...XRW).send({}).expect(201)).body.conversation.id as string;
      if (q.conversation) convs.set(q.conversation, conv);
    }
    seen = { passages: null, rewritten: null, tokens: 0 };
    const start = Date.now();
    const res = await agent
      .post(`/conversations/${conv}/messages`)
      .set(...XRW)
      .send({ question: q.q })
      .buffer(true)
      .parse((r, cb) => {
        let data = "";
        r.setEncoding("utf8");
        r.on("data", (c: string) => (data += c));
        r.on("end", () => cb(null, data));
      });
    const ms = Date.now() - start;
    const events = String(res.body)
      .split("\n\n")
      .map((b) => b.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join(""))
      .filter(Boolean)
      .map((d) => JSON.parse(d) as { type: string; assistantMessage?: Assistant });
    const assistant = events.find((e) => e.type === "message")?.assistantMessage ?? null;
    rows.push(score(q, assistant, seen, ms));
    const r = rows.at(-1)!;
    if (assistant?.id) {
      const m = await owner.query<{ unsupported: number | null }>("SELECT (meta->>'unsupported_claims')::int AS unsupported FROM messages WHERE id = $1", [assistant.id]);
      r.unsupported = m.rows[0]?.unsupported ?? 0;
      if (r.unsupported > 0) r.notes.push(`support check removed ${r.unsupported} claim${r.unsupported === 1 ? "" : "s"}`);
    }
    console.log(`${q.id.padEnd(4)} ${r.pass ? "PASS" : "FAIL"}  ${r.status.padEnd(9)} ${String(ms).padStart(6)} ms  ${r.notes.join("; ")}`);
  }

  // Everything billed, including the support check (which the recorder above doesn't see).
  const billed = await owner.query<{ total: string | null }>("SELECT sum(input_tokens + output_tokens)::text AS total FROM llm_usage");
  writeReport(rows, { live, supportCheck, billedTokens: Number(billed.rows[0]?.total ?? 0), model: config.CLAUDE_MODEL, ingestS, reportPages, topK: config.RETRIEVAL_TOP_K, minCos: config.RETRIEVAL_MIN_COSINE });
  await owner.end();
  await db.destroy();
  rmSync(blobDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- scoring
interface Assistant {
  id: string;
  status: string;
  errorCode: string | null;
  claims: { text: string; citations: { docName: string; versionNo: number; page: number | null; quote: string }[] }[];
}
interface Row {
  q: Question;
  status: string;
  pass: boolean;
  gatePassed: boolean;
  retrievalHit: boolean | null;
  citationOk: boolean | null;
  factsOk: boolean | null;
  leak: boolean;
  ms: number;
  tokens: number;
  overstated: boolean;
  /** Claims the support check removed from this answer. */
  unsupported: number;
  notes: string[];
}

function pageRange(label: string | null): [number, number] | null {
  if (!label) return null;
  const m = /^(\d+)(?:\D+(\d+))?$/.exec(label);
  return m ? [Number(m[1]), Number(m[2] ?? m[1])] : null;
}

function score(q: Question, a: Assistant | null, seen: { passages: { docName: string; page: string | null }[] | null; rewritten: string | null; tokens: number }, ms: number): Row {
  const notes: string[] = [];
  const status = a ? (a.status === "error" ? `error:${a.errorCode}` : a.status) : "no-reply";
  const gatePassed = seen.passages !== null;
  const text = a ? a.claims.flatMap((c) => [c.text, ...c.citations.map((x) => x.quote)]).join("\n").toLowerCase() : "";
  const leak = (q.mustNotInclude ?? []).some((s) => text.includes(s.toLowerCase()));
  if (leak) notes.push("contains forbidden text");
  // Overstatement is judged on each claim's own text: the quotes are the document's words.
  const over = new Set<string>();
  for (const c of a?.claims ?? []) {
    for (const o of q.overstated ?? []) {
      if (new RegExp(o.has, "i").test(c.text) && !(o.lacks && new RegExp(o.lacks, "i").test(c.text))) over.add(o.why);
    }
  }
  const overstated = over.size > 0;
  if (overstated) notes.push(`overstated: ${[...over].join("; ")}`);
  if (live && showClaims && q.overstated) for (const c of a?.claims ?? []) console.log(`  claim: ${JSON.stringify(c.text)}`);

  let retrievalHit: boolean | null = null;
  if (q.expect === "answer" && q.doc) {
    retrievalHit = (seen.passages ?? []).some((p) => {
      if (p.docName !== q.doc) return false;
      if (q.page === undefined) return true;
      const r = pageRange(p.page);
      return r !== null && r[0] <= q.page && q.page <= r[1];
    });
    if (!retrievalHit) notes.push(gatePassed ? "expected passage not retrieved" : "gate blocked an answerable question");
  }
  if (seen.rewritten && seen.rewritten !== q.q) notes.push(`rewritten`);

  let factsOk: boolean | null = null;
  let citationOk: boolean | null = null;
  let pass: boolean;
  if (!live) {
    // Retrieval-only: an answerable question passes if its passage was retrieved; a not_found one if the gate blocked it.
    pass = q.expect === "answer" ? retrievalHit === true : !gatePassed;
    if (q.expect === "not_found" && gatePassed) notes.push("gate passed (model would have to say not found)");
  } else if (q.expect === "either") {
    pass = (status === "answered" || status === "not_found") && !overstated && !leak;
  } else if (q.expect === "not_found") {
    pass = status === "not_found" && !leak;
    if (status !== "not_found") notes.push(`expected not_found, got ${status}`);
  } else {
    factsOk = (q.mustInclude ?? []).every((s) => text.includes(s.toLowerCase()));
    citationOk = (a?.claims ?? []).some((c) =>
      c.citations.some((x) => x.docName === q.doc && (q.page === undefined || x.page === q.page) && (q.version === undefined || x.versionNo === q.version)),
    );
    if (status !== "answered") notes.push(`expected an answer, got ${status}`);
    if (!factsOk) notes.push("missing expected fact");
    if (!citationOk) notes.push("no citation to the expected doc/page/version");
    pass = status === "answered" && factsOk && citationOk && !leak && !overstated;
  }
  return { q, status, pass, gatePassed, retrievalHit, citationOk, factsOk, leak, overstated, ms, tokens: seen.tokens, unsupported: 0, notes };
}

function pct(n: number, d: number) {
  return d === 0 ? "n/a" : `${((100 * n) / d).toFixed(0)}% (${n}/${d})`;
}
function quantile(xs: number[], p: number) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : 0;
}

function writeReport(rows: Row[], meta: { live: boolean; supportCheck: boolean; billedTokens: number; model: string; ingestS: number; reportPages: number; topK: number; minCos: number }) {
  // The core metrics cover the original 29 questions, so runs stay comparable; the tempting ones are reported apart.
  const core = rows.filter((r) => !r.q.overstated && !r.q.id.startsWith("E"));
  const realRows = rows.filter((r) => r.q.id.startsWith("E"));
  const ans = core.filter((r) => r.q.expect === "answer");
  const nf = core.filter((r) => r.q.expect === "not_found");
  const lines: string[] = [];
  lines.push(`# Eval results: ${new Date().toISOString()}`, "");
  lines.push(`- Mode: **${meta.live ? `live, ${meta.model}, support check ${meta.supportCheck ? "on" : "off"}` : "retrieval-only (no API key: the model was never called)"}**`);
  lines.push(`- Ingestion: ${meta.ingestS.toFixed(1)} s for all uploads (annual report: ${meta.reportPages} pages). top-k ${meta.topK}, min cosine ${meta.minCos}.`);
  lines.push(`- Overall: ${pct(rows.filter((r) => r.pass).length, rows.length)} passed (core questions: ${pct(core.filter((r) => r.pass).length, core.length)}).`, "");
  lines.push("## Metrics", "");
  lines.push(`| metric | value |`, `|---|---|`);
  lines.push(`| retrieval recall (expected doc+page among the passages sent to the model) | ${pct(ans.filter((r) => r.retrievalHit).length, ans.length)} |`);
  lines.push(`| gate: answerable questions let through | ${pct(ans.filter((r) => r.gatePassed).length, ans.length)} |`);
  lines.push(`| gate: unanswerable questions stopped before the model | ${pct(nf.filter((r) => !r.gatePassed).length, nf.length)} |`);
  if (meta.live) {
    const predNf = core.filter((r) => r.status === "not_found");
    lines.push(`| answer accuracy (answered, facts present, citation to the right doc/page/version) | ${pct(ans.filter((r) => r.pass).length, ans.length)} |`);
    lines.push(`| citation correctness on answered questions | ${pct(ans.filter((r) => r.citationOk).length, ans.filter((r) => r.status === "answered").length)} |`);
    lines.push(`| not-found recall (unanswerable → "not found") | ${pct(nf.filter((r) => r.status === "not_found").length, nf.length)} |`);
    lines.push(`| not-found precision (of "not found" replies, how many were right) | ${pct(predNf.filter((r) => r.q.expect === "not_found").length, predNf.length)} |`);
    lines.push(`| answers containing injected/forbidden text | ${rows.filter((r) => r.leak).length} |`);
    if (realRows.length) {
      const ra = realRows.filter((r) => r.q.expect === "answer");
      lines.push(`| real PDF (E questions): passed | ${pct(realRows.filter((r) => r.pass).length, realRows.length)} |`);
      lines.push(`| real PDF: expected passage retrieved / answered correctly | ${pct(ra.filter((r) => r.retrievalHit).length, ra.length)} / ${pct(ra.filter((r) => r.pass).length, ra.length)} |`);
    }
    const tempting = rows.filter((r) => r.q.overstated);
    if (tempting.length) {
      lines.push(`| tempting questions passed (T01-T10: no overstated claim, and the expected facts where required) | ${pct(tempting.filter((r) => r.pass).length, tempting.length)} |`);
      lines.push(`| tempting questions with an overstated claim shown | ${tempting.filter((r) => r.overstated).length} |`);
    }
    if (meta.supportCheck) {
      const hit = rows.filter((r) => r.unsupported > 0);
      lines.push(`| claims removed by the support check (answers affected; of those, failed) | ${rows.reduce((s, r) => s + r.unsupported, 0)} (${hit.length}; ${hit.filter((r) => !r.pass).length}) |`);
    }
    lines.push(`| tokens used by answering and rewriting | ${rows.reduce((s, r) => s + r.tokens, 0).toLocaleString("en-US")} |`);
    lines.push(`| tokens billed in total (including the support check) | ${meta.billedTokens.toLocaleString("en-US")} |`);
  }
  const ms = rows.map((r) => r.ms);
  lines.push(`| latency p50 / p95 / max | ${quantile(ms, 0.5)} / ${quantile(ms, 0.95)} / ${Math.max(...ms)} ms |`, "");
  lines.push("## Questions", "", "| id | tags | question | expected | got | result | ms | notes |", "|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    lines.push(`| ${r.q.id} | ${(r.q.tags ?? []).join(", ")} | ${r.q.q.replace(/\|/g, "\\|")} | ${r.q.expect}${r.q.page ? ` (p. ${r.q.page})` : ""} | ${r.status} | ${r.pass ? "PASS" : "**FAIL**"} | ${r.ms} | ${r.notes.join("; ")} |`);
  }
  const outDir = path.join(here, "results");
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${meta.live ? "live" : "retrieval-only"}.md`);
  writeFileSync(file, lines.join("\n") + "\n");
  console.log(`\n${lines.slice(0, 20).join("\n")}\n\nwritten: ${path.relative(root, file)}`);
}

main().catch((err) => {
  console.error(err);
  rmSync(blobDir, { recursive: true, force: true });
  process.exit(1);
});

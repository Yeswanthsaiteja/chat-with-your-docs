"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DocumentDto, PreflightResponse, UploadResponse } from "@app/shared";
import { apiFetch, errorMessage, postJson } from "@/lib/api";
import { sha256Hex } from "@/lib/hash";
import { StatusBadge } from "./StatusBadge";

const ACCEPT = ".pdf,.docx,.txt,.md,.markdown";
/** Files taken from one pick or drop. The API allows 60 uploads per hour by default. */
const MAX_BATCH = 20;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

type Choice = { replaces: string } | { keepSeparate: true };

/**
 * One file in the upload queue.
 * - waiting → checking (hash + preflight) → uploading → done
 * - checking can end in "skipped" (exact duplicate) or "ask" (a document with this name exists)
 * - "ask" waits for the user and does not block the files behind it
 */
interface QueueItem {
  key: number;
  file: File;
  state: "waiting" | "checking" | "uploading" | "ask" | "done" | "skipped" | "error";
  text?: string;
  /** For "ask": the document this file may be a new version of. */
  existing?: DocumentDto;
  /** Known up front for "New version…" on a document, so preflight is skipped. */
  choice?: Choice;
}

const FINISHED: QueueItem["state"][] = ["done", "skipped", "error"];

const STATE_LABEL: Record<QueueItem["state"], string> = {
  waiting: "Waiting",
  checking: "Checking…",
  uploading: "Uploading…",
  ask: "Needs your answer",
  done: "Uploaded",
  skipped: "Skipped",
  error: "Failed",
};

const STATE_STYLE: Record<QueueItem["state"], string> = {
  waiting: "text-zinc-500",
  checking: "text-blue-700",
  uploading: "text-blue-700",
  ask: "text-amber-800",
  done: "text-emerald-700",
  skipped: "text-zinc-500",
  error: "text-red-700",
};

export function DocumentsPanel({ onDocuments }: { onDocuments?: (docs: DocumentDto[]) => void } = {}) {
  const [docs, setDocs] = useState<DocumentDto[] | null>(null);
  useEffect(() => {
    if (docs) onDocuments?.(docs);
  }, [docs, onDocuments]);
  const [notice, setNotice] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const nextKey = useRef(1);
  const inputRef = useRef<HTMLInputElement>(null);

  const [loadFailed, setLoadFailed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const load = useCallback(async () => {
    try {
      const res = await apiFetch("/documents");
      if (!res.ok) throw new Error(String(res.status));
      setDocs(((await res.json()) as { documents: DocumentDto[] }).documents);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Poll while anything is still being ingested.
  const pending = docs?.some((d) => d.current && (d.current.status === "queued" || d.current.status === "processing"));
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [pending, load]);

  const update = useCallback((key: number, patch: Partial<QueueItem>) => {
    setQueue((q) => q.map((i) => (i.key === key ? { ...i, ...patch } : i)));
  }, []);

  /** Sends the file. A 409 name conflict means another upload created the name meanwhile: ask. */
  const upload = useCallback(
    async (item: QueueItem, choice?: Choice) => {
      update(item.key, { state: "uploading", text: undefined });
      const form = new FormData();
      if (choice && "replaces" in choice) form.append("replaces", choice.replaces);
      if (choice && "keepSeparate" in choice) form.append("keep_separate", "true");
      form.append("file", item.file);
      const res = await apiFetch("/documents", { method: "POST", body: form });
      if (res.status === 409) {
        const body = (await res.clone().json().catch(() => null)) as { error?: { code?: string; details?: { document?: DocumentDto } } } | null;
        const existing = body?.error?.details?.document;
        if (body?.error?.code === "name_conflict" && existing) return update(item.key, { state: "ask", existing });
      }
      if (!res.ok) return update(item.key, { state: "error", text: await errorMessage(res) });
      const out = (await res.json()) as UploadResponse;
      update(item.key, {
        state: out.status === "duplicate" ? "skipped" : "done",
        text:
          out.status === "duplicate"
            ? `Already uploaded as "${out.document.name}".`
            : out.status === "new_version"
              ? `Now v${out.document.current?.versionNo ?? "?"} of "${out.document.name}". v${out.retiredVersionNo} was removed and won't be used in answers.`
              : undefined,
      });
      await load();
    },
    [update, load],
  );

  /** Runs one queued file to its next resting state. Never throws. */
  const process = useCallback(
    async (item: QueueItem, choice?: Choice) => {
      try {
        if (choice) return await upload(item, choice);
        update(item.key, { state: "checking" });
        const pre = await postJson("/documents/preflight", { filename: item.file.name, size: item.file.size, sha256: await sha256Hex(item.file) });
        if (!pre.ok) return update(item.key, { state: "error", text: await errorMessage(pre) });
        const p = (await pre.json()) as PreflightResponse;
        if (p.status === "duplicate") return update(item.key, { state: "skipped", text: `Already uploaded as "${p.document.name}".` });
        if (p.status === "new_version") return update(item.key, { state: "ask", existing: p.document });
        await upload(item);
      } catch {
        update(item.key, { state: "error", text: "Upload failed. Check your connection and try again." });
      }
    },
    [update, upload],
  );

  // One file at a time, in order. "ask" items wait for the user without holding up the rest.
  const working = queue.some((i) => i.state === "checking" || i.state === "uploading");
  useEffect(() => {
    if (working) return;
    const next = queue.find((i) => i.state === "waiting");
    if (next) void process(next, next.choice);
  }, [queue, working, process]);

  function enqueue(files: File[], choice?: Choice) {
    setNotice(null);
    const taken = files.slice(0, MAX_BATCH);
    if (files.length > MAX_BATCH) {
      setNotice({ kind: "info", text: `Up to ${MAX_BATCH} files at a time: added the first ${MAX_BATCH}.` });
    }
    setQueue((q) => [...q, ...taken.map((file) => ({ key: nextKey.current++, file, state: "waiting" as const, choice }))]);
  }

  function answer(item: QueueItem, choice: Choice | "skip") {
    if (choice === "skip") return update(item.key, { state: "skipped", text: "Not uploaded.", existing: undefined });
    // Back into the queue with the answer, so it still uploads one file at a time.
    update(item.key, { state: "waiting", choice, existing: undefined });
  }

  async function remove(doc: DocumentDto) {
    if (
      !window.confirm(
        `Permanently delete "${doc.name}"?\n\nIts file, text and all ${doc.versionCount} version(s) are erased. Statements in past answers that quoted it are removed too. This can't be undone.`,
      )
    )
      return;
    setNotice(null);
    const res = await apiFetch(`/documents/${doc.id}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) return setNotice({ kind: "error", text: await errorMessage(res) });
    setNotice({ kind: "info", text: `Deleted "${doc.name}".` });
    await load();
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragging(false);
    const files = [...e.dataTransfer.files];
    if (files.length > 0) enqueue(files);
  }

  const unfinished = queue.filter((i) => !FINISHED.includes(i.state)).length;
  const finished = queue.length - unfinished;

  return (
    <section
      className={`rounded-md transition-colors ${dragging ? "bg-zinc-100 outline-2 outline-dashed outline-zinc-400" : ""}`}
      onDragOver={(e) => {
        if (![...e.dataTransfer.types].includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
      aria-label="Your documents"
    >
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold">Your documents</h2>
        <label className="cursor-pointer rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white focus-within:ring-2 focus-within:ring-zinc-400">
          Upload
          <input
            ref={inputRef}
            type="file"
            accept={ACCEPT}
            multiple
            className="sr-only"
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = "";
              if (files.length > 0) enqueue(files);
            }}
          />
        </label>
      </div>
      <p className="mt-1 text-xs text-zinc-500">
        Drop files here or use Upload. PDF, Word (.docx), text or Markdown. Scanned PDFs aren&apos;t supported.
      </p>

      {notice && (
        <p
          role={notice.kind === "error" ? "alert" : "status"}
          className={`mt-3 rounded-md px-3 py-2 text-sm ${notice.kind === "error" ? "bg-red-50 text-red-700" : "bg-zinc-50 text-zinc-700"}`}
        >
          {notice.text}
        </p>
      )}

      {queue.length > 0 && (
        <div className="mt-3 rounded-md border border-zinc-200">
          <div className="flex items-center justify-between border-b border-zinc-100 px-3 py-1.5 text-xs">
            <span className="font-medium" aria-live="polite">
              {unfinished > 0 ? `${finished} of ${queue.length} done` : `${queue.length} file${queue.length === 1 ? "" : "s"} done`}
            </span>
            {finished > 0 && (
              <button
                onClick={() => setQueue((q) => q.filter((i) => !FINISHED.includes(i.state)))}
                className="text-zinc-500 hover:text-zinc-900 hover:underline"
              >
                Clear finished
              </button>
            )}
          </div>
          <ul className="max-h-72 divide-y divide-zinc-100 overflow-auto" aria-label="Upload queue">
            {queue.map((item) => (
              <li key={item.key} className="px-3 py-2 text-sm">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 truncate" title={item.file.name}>
                    {item.file.name}
                  </span>
                  <span className={`shrink-0 text-xs font-medium ${STATE_STYLE[item.state]}`}>{STATE_LABEL[item.state]}</span>
                </div>
                {item.text && <p className="mt-0.5 text-xs text-zinc-600">{item.text}</p>}
                {item.state === "ask" && item.existing && (
                  <div role="group" aria-label={`New version of ${item.existing.name}?`} className="mt-1.5 rounded-md bg-amber-50 p-2 text-xs">
                    <p>
                      You already have <strong className="break-all">{item.existing.name}</strong>
                      {item.existing.current ? ` (v${item.existing.current.versionNo})` : ""}. Upload this as{" "}
                      <strong>v{item.existing.versionCount + 1}</strong>? The current version&apos;s text is deleted and answers will only use
                      the new one.
                    </p>
                    <div className="mt-1.5 flex flex-wrap gap-2">
                      <button
                        onClick={() => answer(item, { replaces: item.existing!.id })}
                        className="rounded bg-zinc-900 px-2 py-1 text-white"
                      >
                        Upload as v{item.existing.versionCount + 1}
                      </button>
                      <button
                        onClick={() => answer(item, { keepSeparate: true })}
                        className="rounded border border-zinc-300 bg-white px-2 py-1"
                      >
                        Keep both
                      </button>
                      <button onClick={() => answer(item, "skip")} className="px-1 py-1 text-zinc-600 hover:underline">
                        Skip
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {docs === null && loadFailed ? (
        <p className="mt-6 text-sm text-red-700">
          Couldn&apos;t load your documents.{" "}
          <button onClick={() => void load()} className="underline">
            Retry
          </button>
        </p>
      ) : docs === null ? (
        <p className="mt-6 text-sm text-zinc-500">Loading…</p>
      ) : docs.length === 0 ? (
        <p className="mt-6 rounded-md border border-dashed border-zinc-300 p-6 text-center text-sm text-zinc-500">
          No documents yet. Drop files here or use Upload to start asking questions.
        </p>
      ) : (
        <ul className="mt-4 divide-y divide-zinc-100 rounded-md border border-zinc-200">
          {docs.map((d) => (
            <li key={d.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium" title={d.name}>
                  {d.name}
                </p>
                <p className="text-xs text-zinc-500">
                  {d.current ? `v${d.current.versionNo} · ${formatSize(d.current.sizeBytes)}` : "—"}
                  {d.current?.pageCount ? ` · ${d.current.pageCount} pages` : ""}
                  {d.current?.statusDetail && d.current.status !== "ready" ? ` · ${d.current.statusDetail}` : ""}
                </p>
                {d.versionCount > 1 && (
                  <p className="text-xs text-zinc-400">
                    {d.versionCount - 1} earlier version{d.versionCount === 2 ? "" : "s"} replaced and removed
                  </p>
                )}
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                {d.current && <StatusBadge version={d.current} />}
                <label className="cursor-pointer text-xs text-zinc-500 hover:text-zinc-900 hover:underline">
                  New version…
                  <input
                    type="file"
                    accept={ACCEPT}
                    className="sr-only"
                    aria-label={`Upload a new version of ${d.name}`}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      // The user already said which document this replaces.
                      if (f) enqueue([f], { replaces: d.id });
                    }}
                  />
                </label>
                <button
                  onClick={() => void remove(d)}
                  className="text-xs text-zinc-400 hover:text-red-600 hover:underline"
                  aria-label={`Delete ${d.name}`}
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

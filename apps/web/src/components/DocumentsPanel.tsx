"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DocumentDto, PreflightResponse, UploadResponse } from "@app/shared";
import { apiFetch, errorMessage, postJson } from "@/lib/api";
import { sha256Hex } from "@/lib/hash";
import { StatusBadge } from "./StatusBadge";

const ACCEPT = ".pdf,.docx,.txt,.md,.markdown";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function DocumentsPanel({ onDocuments }: { onDocuments?: (docs: DocumentDto[]) => void } = {}) {
  const [docs, setDocs] = useState<DocumentDto[] | null>(null);
  useEffect(() => {
    if (docs) onDocuments?.(docs);
  }, [docs, onDocuments]);
  const [notice, setNotice] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<{ file: File; document: DocumentDto } | null>(null);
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

  /** Sends the file. `choice` answers "new version or separate document?" when the name already exists. */
  async function send(file: File, choice?: { replaces: string } | { keepSeparate: true }) {
    const form = new FormData();
    if (choice && "replaces" in choice) form.append("replaces", choice.replaces);
    if (choice && "keepSeparate" in choice) form.append("keep_separate", "true");
    form.append("file", file);
    const res = await apiFetch("/documents", { method: "POST", body: form });
    if (res.status === 409) {
      const body = (await res.clone().json().catch(() => null)) as { error?: { code?: string; details?: { document?: DocumentDto } } } | null;
      const existing = body?.error?.details?.document;
      if (body?.error?.code === "name_conflict" && existing) return setConfirm({ file, document: existing });
    }
    if (!res.ok) return setNotice({ kind: "error", text: await errorMessage(res) });
    const out = (await res.json()) as UploadResponse;
    setNotice({
      kind: "info",
      text:
        out.status === "duplicate"
          ? `This exact file is already uploaded as "${out.document.name}".`
          : out.status === "new_version"
            ? `Uploaded v${out.document.current?.versionNo ?? "?"} of "${out.document.name}". v${out.retiredVersionNo} was removed and won't be used in answers. Processing…`
            : `Uploaded "${out.document.name}". Processing…`,
    });
    await load();
  }

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setNotice(null);
    try {
      await task();
    } catch {
      setNotice({ kind: "error", text: "Upload failed. Check your connection and try again." });
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  function onFile(file: File) {
    setConfirm(null);
    return run(async () => {
      const pre = await postJson("/documents/preflight", { filename: file.name, size: file.size, sha256: await sha256Hex(file) });
      if (!pre.ok) return setNotice({ kind: "error", text: await errorMessage(pre) });
      const p = (await pre.json()) as PreflightResponse;
      if (p.status === "duplicate") {
        return setNotice({ kind: "info", text: `This exact file is already uploaded as "${p.document.name}".` });
      }
      if (p.status === "new_version") return setConfirm({ file, document: p.document });
      await send(file);
    });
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

  /** "New version…" on a document: the user already said which document this replaces. */
  function onNewVersionOf(doc: DocumentDto, file: File) {
    setConfirm(null);
    return run(() => send(file, { replaces: doc.id }));
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragging(false);
    if (busy) return;
    const files = [...e.dataTransfer.files];
    if (files.length === 0) return;
    if (files.length > 1) setNotice({ kind: "info", text: "One file at a time, please: uploading the first one." });
    void onFile(files[0]!);
  }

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
        <label className={`cursor-pointer rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white ${busy ? "opacity-50" : ""}`}>
          {busy ? "Uploading…" : "Upload"}
          <input
            ref={inputRef}
            type="file"
            accept={ACCEPT}
            className="sr-only"
            disabled={busy}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onFile(f);
            }}
          />
        </label>
      </div>
      <p className="mt-1 text-xs text-zinc-500">Drop a file here or use Upload. PDF, Word (.docx), text or Markdown. Scanned PDFs aren&apos;t supported.</p>

      {notice && (
        <p
          role={notice.kind === "error" ? "alert" : "status"}
          className={`mt-3 rounded-md px-3 py-2 text-sm ${notice.kind === "error" ? "bg-red-50 text-red-700" : "bg-zinc-50 text-zinc-700"}`}
        >
          {notice.text}
        </p>
      )}

      {confirm && (
        <div role="dialog" aria-label="New version?" className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
          <p>
            You already have <strong className="break-all">{confirm.document.name}</strong>
            {confirm.document.current ? ` (v${confirm.document.current.versionNo})` : ""}. Upload{" "}
            <span className="break-all">&ldquo;{confirm.file.name}&rdquo;</span> as{" "}
            <strong>v{confirm.document.versionCount + 1}</strong>?
          </p>
          <p className="mt-1 text-xs text-zinc-600">
            The current version&apos;s text is deleted and answers will only use the new one. Past answers keep their quotes, marked as from
            an older version.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              disabled={busy}
              onClick={() => {
                const c = confirm;
                setConfirm(null);
                void run(() => send(c.file, { replaces: c.document.id }));
              }}
              className="rounded-md bg-zinc-900 px-3 py-1 text-white disabled:opacity-50"
            >
              Upload as v{confirm.document.versionCount + 1}
            </button>
            <button
              disabled={busy}
              onClick={() => {
                const c = confirm;
                setConfirm(null);
                void run(() => send(c.file, { keepSeparate: true }));
              }}
              className="rounded-md border border-zinc-300 bg-white px-3 py-1 disabled:opacity-50"
            >
              Keep both
            </button>
            <button onClick={() => setConfirm(null)} className="px-2 py-1 text-zinc-600 hover:underline">
              Cancel
            </button>
          </div>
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
          No documents yet. Drop a file here or use Upload to start asking questions.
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
                <label className={`cursor-pointer text-xs text-zinc-500 hover:text-zinc-900 hover:underline ${busy ? "pointer-events-none opacity-50" : ""}`}>
                  New version…
                  <input
                    type="file"
                    accept={ACCEPT}
                    className="sr-only"
                    disabled={busy}
                    aria-label={`Upload a new version of ${d.name}`}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) void onNewVersionOf(d, f);
                    }}
                  />
                </label>
                <button
                  onClick={() => void remove(d)}
                  disabled={busy}
                  className="text-xs text-zinc-400 hover:text-red-600 hover:underline disabled:opacity-50"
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

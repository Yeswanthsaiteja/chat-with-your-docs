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
  const inputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const res = await apiFetch("/documents");
    if (res.ok) setDocs(((await res.json()) as { documents: DocumentDto[] }).documents);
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

  async function onFile(file: File) {
    setBusy(true);
    setNotice(null);
    try {
      const pre = await postJson("/documents/preflight", { filename: file.name, size: file.size, sha256: await sha256Hex(file) });
      if (!pre.ok) return setNotice({ kind: "error", text: await errorMessage(pre) });
      const p = (await pre.json()) as PreflightResponse;
      if (p.status === "duplicate") {
        return setNotice({ kind: "info", text: `This exact file is already uploaded as "${p.document.name}".` });
      }
      if (p.status === "new_version") {
        return setNotice({ kind: "error", text: `You already have a document named "${p.document.name}". Uploading new versions is coming soon.` });
      }
      const form = new FormData();
      form.append("file", file);
      const res = await apiFetch("/documents", { method: "POST", body: form });
      if (!res.ok) return setNotice({ kind: "error", text: await errorMessage(res) });
      const out = (await res.json()) as UploadResponse;
      setNotice({ kind: "info", text: out.status === "duplicate" ? "Already uploaded." : `Uploaded "${out.document.name}". Processing…` });
      await load();
    } catch {
      setNotice({ kind: "error", text: "Upload failed. Check your connection and try again." });
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <section className="mt-6">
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
      <p className="mt-1 text-xs text-zinc-500">PDF, Word (.docx), text or Markdown. Scanned PDFs aren&apos;t supported.</p>

      {notice && (
        <p
          role={notice.kind === "error" ? "alert" : "status"}
          className={`mt-3 rounded-md px-3 py-2 text-sm ${notice.kind === "error" ? "bg-red-50 text-red-700" : "bg-zinc-50 text-zinc-700"}`}
        >
          {notice.text}
        </p>
      )}

      {docs === null ? (
        <p className="mt-6 text-sm text-zinc-500">Loading…</p>
      ) : docs.length === 0 ? (
        <p className="mt-6 rounded-md border border-dashed border-zinc-300 p-6 text-center text-sm text-zinc-500">
          No documents yet. Upload one to start asking questions.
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
              </div>
              {d.current && <StatusBadge version={d.current} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

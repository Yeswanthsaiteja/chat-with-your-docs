"use client";

import { useEffect, useRef, useState } from "react";
import type { CitationDetailDto } from "@app/shared";
import { apiFetch } from "@/lib/api";
import { SkeletonRows } from "./ui";

/** Side panel: where a citation came from, with the quote highlighted inside its full passage. */
export function CitationPanel({ citationId, onClose }: { citationId: string; onClose: () => void }) {
  const [detail, setDetail] = useState<CitationDetailDto | null>(null);
  const [error, setError] = useState(false);
  const markRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setDetail(null);
    setError(false);
    apiFetch(`/citations/${citationId}`)
      .then(async (r) => (r.ok ? setDetail((await r.json()) as CitationDetailDto) : setError(true)))
      .catch(() => setError(true));
  }, [citationId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Long passages: bring the highlighted quote into view. Move focus into the panel for keyboard users.
  useEffect(() => {
    if (detail) markRef.current?.scrollIntoView({ block: "center" });
  }, [detail]);
  useEffect(() => {
    closeRef.current?.focus();
  }, [citationId]);

  const c = detail?.citation;
  const passage = detail?.passage ?? null;
  const at = c && passage ? passage.indexOf(c.quote) : -1;

  return (
    <aside className="flex h-full flex-col border-l border-zinc-200 bg-white" aria-label="Citation source">
      <div className="flex items-start justify-between gap-2 border-b border-zinc-200 p-4">
        <div className="min-w-0">
          <p className="text-xs uppercase tracking-wide text-zinc-500">Source</p>
          {c ? (
            <div key={citationId} className="fade-in">
              <p className="truncate font-medium" title={c.docName}>
                {c.docName}
              </p>
              <p className="text-sm text-zinc-600">
                v{c.versionNo}
                {c.page !== null && <> · p. {c.page}</>}
                {c.section && <> · § {c.section}</>}
              </p>
            </div>
          ) : error ? (
            <p className="fade-in text-sm text-zinc-500">This source is no longer available.</p>
          ) : (
            <div className="mt-1 w-56">
              <SkeletonRows rows={2} label="Loading…" />
            </div>
          )}
        </div>
        <button ref={closeRef} onClick={onClose} className="rounded-md px-2 py-1 text-zinc-500 transition-all duration-150 hover:rotate-90 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Close source panel">
          ✕
        </button>
      </div>
      {c?.superseded && (
        <p className="border-b border-zinc-200 bg-zinc-50 px-4 py-2 text-xs text-zinc-600">
          This answer quoted v{c.versionNo}, which has since been replaced. Its text was deleted; the quote is kept only as a record of
          what the answer said. New answers use the current version.
        </p>
      )}
      <div className="flex-1 overflow-auto p-4 text-sm leading-relaxed">
        {c && passage && at >= 0 ? (
          // Plain text only: document content is never rendered as HTML or markdown.
          <p key={citationId} className="fade-in whitespace-pre-wrap break-words font-mono text-[13px] text-zinc-700">
            {passage.slice(0, at)}
            <mark ref={markRef} className="highlight-glow rounded bg-amber-200 px-0.5 text-zinc-900">{passage.slice(at, at + c.quote.length)}</mark>
            {passage.slice(at + c.quote.length)}
          </p>
        ) : c ? (
          <div key={citationId} className="fade-in">
            <p className="mb-2 text-xs text-zinc-500">{passage ? "Quoted text:" : "The full passage is no longer stored; the quoted text was:"}</p>
            <blockquote className="whitespace-pre-wrap border-l-4 border-amber-300 pl-3 text-zinc-800">{c.quote}</blockquote>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

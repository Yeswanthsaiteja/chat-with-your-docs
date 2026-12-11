"use client";

import { useEffect, useRef, useState } from "react";
import type { DocumentDto } from "@app/shared";

interface Props {
  scope: string[] | null;
  documents: DocumentDto[];
  onChange: (ids: string[] | null) => void;
}

/** "Answer only from…": all documents, or a chosen subset. Closes on outside click and Escape. */
export function ScopePicker({ scope, documents, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const names = scope?.map((id) => documents.find((d) => d.id === id)?.name).filter(Boolean) ?? [];
  const label = !scope ? "All documents" : scope.length === 0 ? "No documents" : names.length === 1 ? names[0]! : `${scope.length} documents`;

  return (
    <div ref={ref} className="relative text-sm">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="true"
        className={`btn btn-ghost max-w-[12rem] rounded-lg px-2 py-1 font-normal ${scope?.length === 0 ? "border-amber-400 text-amber-800" : "text-zinc-700"}`}
        aria-label={`Answer from: ${label}`}
        title="Which documents answers may use"
      >
        <span className="truncate">{label}</span>
        <span aria-hidden className={`inline-block transition-transform duration-200 ${open ? "rotate-180" : ""}`}>
          ▾
        </span>
      </button>
      {open && (
        <div className="glass-strong popover-in absolute right-0 z-20 mt-1.5 max-h-80 w-72 overflow-auto rounded-xl border border-zinc-200 p-3 shadow-xl">
          <p className="mb-2 text-xs text-zinc-500">Answer only from:</p>
          <label className="mb-1 flex cursor-pointer items-center gap-2 rounded-md px-1 py-0.5 transition-colors hover:bg-zinc-100">
            <input type="checkbox" checked={!scope} onChange={() => onChange(null)} /> All documents
          </label>
          {documents.length === 0 && <p className="text-xs text-zinc-500">You have no documents yet.</p>}
          {documents.map((d) => {
            const ready = d.current?.status === "ready";
            return (
              <label key={d.id} className={`flex items-center gap-2 rounded-md px-1 py-0.5 transition-colors ${ready ? "cursor-pointer hover:bg-zinc-100" : "text-zinc-400"}`} title={ready ? d.name : "Not ready yet"}>
                <input
                  type="checkbox"
                  checked={Boolean(scope?.includes(d.id))}
                  disabled={!ready && !scope?.includes(d.id)}
                  onChange={(e) => {
                    const cur = scope ?? [];
                    const next = e.target.checked ? [...cur, d.id] : cur.filter((x) => x !== d.id);
                    onChange(next.length ? next : null);
                  }}
                />
                <span className="truncate">{d.name}</span>
                {!ready && <span className="ml-auto shrink-0 text-xs">{d.current?.status ?? ""}</span>}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

import type { VersionDto } from "@app/shared";

const STYLES: Record<VersionDto["status"], string> = {
  queued: "bg-zinc-100 text-zinc-700",
  processing: "bg-blue-50 text-blue-700",
  ready: "bg-emerald-50 text-emerald-700",
  failed: "bg-red-50 text-red-700",
  unsupported: "bg-amber-50 text-amber-800",
};

const DOTS: Record<VersionDto["status"], string> = {
  queued: "bg-zinc-400",
  processing: "bg-blue-700 pulse-dot",
  ready: "bg-emerald-700",
  failed: "bg-red-700",
  unsupported: "bg-amber-800",
};

const LABELS: Record<VersionDto["status"], string> = {
  queued: "Queued",
  processing: "Processing",
  ready: "Ready",
  failed: "Failed",
  unsupported: "Unsupported",
};

export function StatusBadge({ version }: { version: VersionDto }) {
  const p = version.progress;
  const label =
    version.status === "processing" && p && p.total > 0 ? `Processing · ${p.done}/${p.total} ${p.unit}` : LABELS[version.status];
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-current/10 transition-colors duration-300 ${version.status === "processing" || version.status === "queued" ? "badge-sweep" : ""} ${STYLES[version.status]}`}
      title={version.statusDetail ?? undefined}
      aria-live={version.status === "processing" ? "polite" : undefined}
    >
      {/* Keyed by status so a change (processing → ready) pops the dot in. */}
      <span key={version.status} className={`pop-in h-1.5 w-1.5 rounded-full ${DOTS[version.status]}`} aria-hidden />
      {label}
    </span>
  );
}

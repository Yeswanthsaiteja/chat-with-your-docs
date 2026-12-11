/** Small presentational pieces shared by the pages: no state, no data. */

export function Spinner({ className = "" }: { className?: string }) {
  return <span className={`spinner ${className}`} aria-hidden />;
}

/** A tick that draws itself; used for success states. */
export function SuccessCheck({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" className={`check-draw pop-in h-4 w-4 shrink-0 ${className}`} aria-hidden fill="none">
      <circle cx="10" cy="10" r="9" fill="currentColor" opacity="0.15" />
      <path d="M6 10.5l2.6 2.5L14 7.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function BrandMark({ size = "md" }: { size?: "sm" | "md" }) {
  const box = size === "sm" ? "h-7 w-7" : "h-10 w-10";
  const icon = size === "sm" ? "h-4 w-4" : "h-5 w-5";
  return (
    <span className={`brand-mark ${box}`} aria-hidden>
      <svg viewBox="0 0 24 24" className={icon} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
        <path d="M14 3v5h5" />
        <path d="M9 13h6M9 17h4" />
      </svg>
    </span>
  );
}

/** Full-page "Loading…" while the session is checked. */
export function LoadingScreen() {
  return (
    <main className="fade-in flex min-h-dvh items-center justify-center gap-3 p-8 text-sm text-zinc-500" role="status">
      <Spinner className="text-zinc-400" />
      Loading…
    </main>
  );
}

/** Placeholder rows while a list loads. The label keeps it meaningful to screen readers. */
export function SkeletonRows({ rows = 3, label = "Loading…" }: { rows?: number; label?: string }) {
  return (
    <div role="status" className="space-y-2">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className={`skeleton h-7 ${["w-full", "w-5/6", "w-2/3"][i % 3]}`} aria-hidden />
      ))}
    </div>
  );
}

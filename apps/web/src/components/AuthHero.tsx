import { BrandMark } from "./ui";

const FEATURES = [
  { title: "Every claim cited", text: "Each sentence links to the exact passage it came from." },
  { title: "Checked, not guessed", text: "Quotes are verified against your file, or the claim is dropped." },
  { title: "Private by design", text: "Only you can see your documents. Delete means gone." },
];

/**
 * The left half of the sign-in page: what DocChat does, shown as a looping demo
 * (question → answer → highlighted source → verified). Decorative; the form is the page.
 */
export function AuthHero() {
  return (
    <section className="hidden lg:block" aria-label="About DocChat">
      <div className="enter flex items-center gap-2.5">
        <BrandMark />
        <span className="text-lg font-semibold tracking-tight">DocChat</span>
      </div>
      <p className="enter mt-8 text-5xl font-semibold leading-[1.05] tracking-tight text-zinc-900">
        Answers you can <span className="text-gradient">trust</span>,
        <br />
        straight from your documents.
      </p>
      <p className="enter mt-4 max-w-md text-zinc-600">
        Upload PDFs, Word files and notes. Ask anything. Get answers built only from verified quotes.
      </p>

      <div className="demo tilt card spotlight mt-8 max-w-md space-y-3 p-5" aria-hidden>
        <div className="flex justify-end">
          <p className="demo-q whitespace-nowrap rounded-2xl rounded-br-md bg-gradient-to-b from-zinc-800 to-zinc-900 px-4 py-2 text-sm text-white shadow-md">
            What&apos;s the hotel limit in capital cities?
          </p>
        </div>
        <div className="relative h-[3.25rem]">
          <div className="demo-thinking absolute left-0 top-1 flex items-center gap-2 text-sm text-zinc-500">
            <span className="orb" />
            Checking every quote…
          </div>
          <p className="demo-a absolute left-0 top-0 rounded-2xl rounded-bl-md border border-zinc-200 bg-white px-4 py-2.5 text-sm shadow-sm">
            Up to €180 per night in capital cities.{" "}
            <span className="demo-chip inline-flex h-5 min-w-5 items-center justify-center rounded-md bg-amber-100 px-1 align-text-top text-[11px] font-medium text-amber-900">
              1
            </span>
          </p>
        </div>
        <div className="demo-source rounded-xl border border-zinc-200 bg-zinc-50 p-3">
          <p className="text-[11px] uppercase tracking-wide text-zinc-500">Source · travel-policy.pdf · v2 · p. 4</p>
          <p className="mt-1 font-mono text-[12px] leading-relaxed text-zinc-700">
            Employees <span className="demo-mark rounded px-0.5 text-zinc-900">may book hotels up to 180 euros per night in capital cities</span>{" "}
            and 140 euros elsewhere.
          </p>
          <p className="demo-verified mt-2 inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
            <svg viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5.5 10.5l3 3 6-7" />
            </svg>
            Quote verified in the source
          </p>
        </div>
      </div>

      <ul className="stagger mt-8 grid max-w-md gap-3">
        {FEATURES.map((f) => (
          <li key={f.title} className="flex gap-3">
            <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-gradient-to-br from-amber-400 to-emerald-700 ring-4 ring-amber-400/20" aria-hidden />
            <span className="text-sm">
              <strong className="font-medium text-zinc-900">{f.title}.</strong> <span className="text-zinc-600">{f.text}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

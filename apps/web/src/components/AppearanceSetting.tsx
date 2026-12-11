"use client";

import { useEffect, useState } from "react";
import { applyTheme, currentTheme, THEMES, type Theme } from "@/lib/theme";

const LABELS: Record<Theme, string> = { system: "System", light: "Light", dark: "Dark" };
const HINTS: Record<Theme, string> = {
  system: "Follows your device's light or dark setting.",
  light: "Always light, whatever your device uses.",
  dark: "Always dark, whatever your device uses.",
};
// Fixed classes, not a computed style: the CSP blocks style attributes.
const SLIDER: Record<Theme, string> = { system: "translate-x-0", light: "translate-x-full", dark: "translate-x-[200%]" };

function Icon({ theme }: { theme: Theme }) {
  const common = { viewBox: "0 0 20 20", className: "h-4 w-4", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round" } as const;
  if (theme === "light")
    return (
      <svg {...common} aria-hidden>
        <circle cx="10" cy="10" r="3.5" />
        <path d="M10 2v1.5M10 16.5V18M2 10h1.5M16.5 10H18M4.3 4.3l1.1 1.1M14.6 14.6l1.1 1.1M4.3 15.7l1.1-1.1M14.6 5.4l1.1-1.1" />
      </svg>
    );
  if (theme === "dark")
    return (
      <svg {...common} aria-hidden>
        <path d="M16.5 12.5A7 7 0 0 1 7.5 3.5a7 7 0 1 0 9 9z" />
      </svg>
    );
  return (
    <svg {...common} aria-hidden>
      <rect x="2.5" y="3.5" width="15" height="10" rx="1.5" />
      <path d="M7 17h6M10 13.5V17" />
    </svg>
  );
}

/** Settings → Appearance: System, Light or Dark. A radio group, so it works with arrow keys and screen readers. */
export function AppearanceSetting() {
  const [theme, setTheme] = useState<Theme>("system");
  useEffect(() => setTheme(currentTheme()), []);

  function choose(t: Theme) {
    setTheme(t);
    applyTheme(t);
  }

  return (
    <fieldset>
      <legend className="sr-only">Theme</legend>
      <div className="relative grid grid-cols-3 rounded-xl border border-zinc-200 bg-zinc-100/70 p-1">
        {/* The highlight slides under the chosen option. */}
        <span
          aria-hidden
          className={`absolute inset-y-1 left-1 w-[calc((100%-0.5rem)/3)] rounded-lg bg-white shadow-sm ring-1 ring-zinc-200 transition-transform duration-300 ease-out ${SLIDER[theme]}`}
        />
        {THEMES.map((t) => (
          <label
            key={t}
            className={`relative z-10 flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-sm transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-zinc-900 ${
              theme === t ? "font-medium text-zinc-900" : "text-zinc-500 hover:text-zinc-800"
            }`}
          >
            <input type="radio" name="theme" value={t} checked={theme === t} onChange={() => choose(t)} className="sr-only" />
            <Icon theme={t} />
            {LABELS[t]}
          </label>
        ))}
      </div>
      <p key={theme} className="fade-in mt-2 text-xs text-zinc-500" aria-live="polite">
        {HINTS[theme]}
      </p>
    </fieldset>
  );
}

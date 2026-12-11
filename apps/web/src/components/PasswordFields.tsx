"use client";

import { useId, useState } from "react";
import { PASSWORD_MAX, PASSWORD_RULES, passwordContainsEmail, passwordProblems } from "@app/shared";

const INPUT = "field w-full rounded-lg border border-zinc-300 px-3 py-2 pr-16 outline-none";

/** A password input with a Show/Hide toggle. The value never leaves this component except through onChange. */
export function PasswordInput({
  label,
  value,
  onChange,
  autoComplete,
  describedBy,
  invalid,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: "current-password" | "new-password";
  describedBy?: string;
  invalid?: boolean;
}) {
  const [shown, setShown] = useState(false);
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <div className="relative mt-1">
        <input
          id={id}
          type={shown ? "text" : "password"}
          autoComplete={autoComplete}
          required
          maxLength={PASSWORD_MAX}
          spellCheck={false}
          autoCapitalize="off"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          className={`${INPUT} ${invalid ? "border-red-400" : ""}`}
        />
        <button
          type="button"
          onClick={() => setShown((s) => !s)}
          aria-label={shown ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          aria-pressed={shown}
          className="absolute inset-y-0 right-0 rounded-r-lg px-3 text-xs font-medium text-zinc-600 transition-colors hover:text-zinc-900"
        >
          {shown ? "Hide" : "Show"}
        </button>
      </div>
    </div>
  );
}

/** Live checklist of the sign-up rules (the same list the API enforces). */
export function PasswordChecklist({ id, password, email }: { id: string; password: string; email?: string }) {
  const items = [
    // Nothing is "met" on an empty field, or "not a common password" would tick before typing.
    ...PASSWORD_RULES.map((r) => ({ key: r.id, label: r.label, ok: password.length > 0 && r.test(password) })),
    { key: "email", label: "Doesn't contain your email name", ok: password.length > 0 && !passwordContainsEmail(password, email) },
  ];
  const met = items.filter((i) => i.ok).length;
  const strength = password.length === 0 ? 0 : met === items.length ? (password.length >= 16 ? 3 : 2) : 1;
  const bar = ["bg-zinc-200", "bg-red-500", "bg-amber-500", "bg-emerald-600"][strength];
  // Fixed classes, not an inline style: the CSP (style-src with a nonce) blocks style attributes.
  const width = ["w-0", "w-1/3", "w-2/3", "w-full"][strength];
  const word = ["", "Weak", "Good", "Strong"][strength];
  return (
    <div id={id} className="mt-2 space-y-2">
      <div className="flex items-center gap-2" aria-hidden={password.length === 0}>
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-200">
          <div className={`h-full rounded-full ${width} ${bar} transition-all duration-500 ease-out`} />
        </div>
        <span className="w-12 text-right text-xs text-zinc-600">{word}</span>
      </div>
      <ul className="grid grid-cols-1 gap-x-3 gap-y-0.5 text-xs sm:grid-cols-2" aria-label="Password requirements">
        {items.map((i) => (
          <li key={i.key} className={`transition-colors duration-300 ${i.ok ? "text-emerald-700" : "text-zinc-500"}`}>
            {/* Keyed so the tick pops in when a rule becomes met. */}
            <span key={String(i.ok)} aria-hidden className={`inline-block w-3 ${i.ok ? "pop-in" : ""}`}>
              {i.ok ? "✓" : "○"}
            </span>{" "}
            {i.label}
            <span className="sr-only">{i.ok ? " (met)" : " (not met)"}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** First problem with a new password + confirmation, or null when both are fine. */
export function newPasswordError(password: string, confirm: string, email?: string): string | null {
  const problems = passwordProblems(password, email);
  if (problems.length > 0) return problems[0]!;
  if (password !== confirm) return "The two passwords don't match";
  return null;
}

/** "Passwords match" / "don't match" hint under the confirmation field. */
export function MatchHint({ id, password, confirm }: { id: string; password: string; confirm: string }) {
  if (!confirm) return <span id={id} />;
  const same = password === confirm;
  return (
    <span id={id} key={String(same)} role="status" className={`fade-in mt-1 block text-xs ${same ? "text-emerald-700" : "text-red-700"}`}>
      {same ? "✓ Passwords match" : "Passwords don't match"}
    </span>
  );
}

"use client";

import { useState, type FormEvent } from "react";
import { apiFetch, errorMessage } from "@/lib/api";
import { MatchHint, newPasswordError, PasswordChecklist, PasswordInput } from "./PasswordFields";
import { Spinner, SuccessCheck } from "./ui";

/** Change password: needs the current one; the API then signs out every other session. */
export function ChangePasswordForm({ email, onChanged }: { email: string; onChanged?: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setDone(false);
    if (!current) return setError("Enter your current password");
    const problem = newPasswordError(next, confirm, email) ?? (next === current ? "The new password must be different from the current one" : null);
    if (problem) return setError(problem);
    setBusy(true);
    try {
      const res = await apiFetch("/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      });
      if (res.status === 204) {
        setCurrent("");
        setNext("");
        setConfirm("");
        setDone(true);
        onChanged?.();
        return;
      }
      setError(await errorMessage(res));
    } catch {
      setError("Couldn't reach the server. Your password was not changed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <PasswordInput label="Current password" value={current} onChange={setCurrent} autoComplete="current-password" />
      <div>
        <PasswordInput label="New password" value={next} onChange={setNext} autoComplete="new-password" describedBy="new-pw-rules" />
        <PasswordChecklist id="new-pw-rules" password={next} email={email} />
      </div>
      <div>
        <PasswordInput
          label="Confirm new password"
          value={confirm}
          onChange={setConfirm}
          autoComplete="new-password"
          describedBy="new-pw-match"
          invalid={confirm.length > 0 && confirm !== next}
        />
        <MatchHint id="new-pw-match" password={next} confirm={confirm} />
      </div>
      {error && (
        <p key={error} role="alert" className="shake rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}
      {done && (
        <p role="status" className="pop-in flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800 ring-1 ring-emerald-700/15">
          <SuccessCheck />
          Password changed. Every other device has been signed out.
        </p>
      )}
      <button type="submit" disabled={busy} className="btn btn-primary px-3 py-1.5 text-sm disabled:opacity-60">
        {busy ? (
          <>
            <Spinner /> Saving…
          </>
        ) : (
          "Change password"
        )}
      </button>
    </form>
  );
}

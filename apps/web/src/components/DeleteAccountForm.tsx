"use client";

import { useState } from "react";
import { apiFetch, errorMessage } from "@/lib/api";
import { Spinner } from "./ui";

/** Account deletion: asks for the password and an explicit typed confirmation. */
export function DeleteAccountForm({ email, onDeleted }: { email: string; onDeleted: () => void }) {
  const [password, setPassword] = useState("");
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch("/auth/account", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (res.status === 204) return onDeleted();
      setError(await errorMessage(res));
    } catch {
      setError("Couldn't reach the server. Nothing was deleted.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <p className="text-sm text-zinc-700">
        This permanently erases <strong className="break-all">{email}</strong> and everything in it: all documents and their files, every
        version, all conversations and answers. It can&apos;t be undone.
      </p>
      <label className="block text-sm">
        Password
        <input
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="field mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 outline-none"
        />
      </label>
      <label className="block text-sm">
        Type <strong>delete</strong> to confirm
        <input value={typed} onChange={(e) => setTyped(e.target.value)} className="field mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 outline-none" />
      </label>
      {error && (
        <p key={error} role="alert" className="shake text-sm text-red-700">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={busy || !password || typed.trim().toLowerCase() !== "delete"}
        className="btn btn-danger px-3 py-1.5 text-sm disabled:opacity-40"
      >
        {busy ? (
          <>
            <Spinner /> Deleting…
          </>
        ) : (
          "Delete my account and everything in it"
        )}
      </button>
    </form>
  );
}

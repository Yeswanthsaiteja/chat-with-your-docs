"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { errorMessage, postJson } from "@/lib/api";
import { MatchHint, newPasswordError, PasswordChecklist, PasswordInput } from "./PasswordFields";

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isSignup = mode === "signup";
  const [expired, setExpired] = useState(false);
  useEffect(() => setExpired(new URLSearchParams(window.location.search).has("expired")), []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!email.trim()) return setError("Enter your email address");
    if (!password) return setError("Enter your password");
    if (isSignup) {
      // Same rules as the API, checked here first so the user gets instant feedback.
      const problem = newPasswordError(password, confirm, email);
      if (problem) return setError(problem);
    }
    setBusy(true);
    try {
      const res = await postJson(isSignup ? "/auth/signup" : "/auth/login", { email, password, remember });
      if (!res.ok) {
        setError(await errorMessage(res));
        return;
      }
      router.replace("/app");
    } catch {
      setError("Can't reach the server. Is the API running?");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-4 py-8">
      <h1 className="text-2xl font-semibold">{isSignup ? "Create your account" : "Sign in"}</h1>
      <p className="mt-1 text-sm text-zinc-600">
        {isSignup ? "Your documents are private to your account." : "Welcome back."}
      </p>
      {expired && !isSignup && (
        <p role="status" className="mt-4 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
          Your session ended. Please sign in again.
        </p>
      )}
      <form onSubmit={onSubmit} className="mt-6 space-y-4" noValidate>
        <label className="block">
          <span className="text-sm font-medium">Email</span>
          <input
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="mt-1 w-full rounded-md border border-zinc-300 px-3 py-2 outline-none focus:border-zinc-900"
          />
        </label>

        <div>
          <PasswordInput
            label="Password"
            value={password}
            onChange={setPassword}
            autoComplete={isSignup ? "new-password" : "current-password"}
            describedBy={isSignup ? "pw-rules" : undefined}
          />
          {isSignup && <PasswordChecklist id="pw-rules" password={password} email={email} />}
        </div>

        {isSignup && (
          <div>
            <PasswordInput
              label="Confirm password"
              value={confirm}
              onChange={setConfirm}
              autoComplete="new-password"
              describedBy="pw-match"
              invalid={confirm.length > 0 && confirm !== password}
            />
            <MatchHint id="pw-match" password={password} confirm={confirm} />
          </div>
        )}

        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="mt-0.5 h-4 w-4 accent-zinc-900" />
          <span>
            Keep me signed in
            <span className="block text-xs text-zinc-500">
              {remember ? "For 30 days on this device. Don't use on a shared computer." : "You'll be signed out when you close the browser."}
            </span>
          </span>
        </label>

        {error && (
          <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-md bg-zinc-900 px-3 py-2 font-medium text-white disabled:opacity-50"
        >
          {busy ? "Please wait…" : isSignup ? "Create account" : "Sign in"}
        </button>
      </form>
      <p className="mt-6 text-sm text-zinc-600">
        {isSignup ? "Already have an account? " : "New here? "}
        <Link href={isSignup ? "/login" : "/signup"} className="font-medium text-zinc-900 underline">
          {isSignup ? "Sign in" : "Create an account"}
        </Link>
      </p>
    </main>
  );
}

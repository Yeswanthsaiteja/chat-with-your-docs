"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { errorMessage, postJson } from "@/lib/api";
import { MatchHint, newPasswordError, PasswordChecklist, PasswordInput } from "./PasswordFields";
import { AuthHero } from "./AuthHero";
import { BrandMark, Spinner, SuccessCheck } from "./ui";

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Purely visual: shown on the button while the app page loads after a successful sign-in.
  const [signedIn, setSignedIn] = useState(false);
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
      setSignedIn(true);
      router.replace("/app");
    } catch {
      setError("Can't reach the server. Is the API running?");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto grid min-h-dvh max-w-6xl items-center gap-12 px-4 py-10 lg:grid-cols-[1.15fr_1fr] lg:px-10">
      <AuthHero />
      <div className="mx-auto w-full max-w-md">
      <div className="enter mb-6 flex items-center gap-2.5 lg:hidden">
        <BrandMark />
        <span className="text-lg font-semibold tracking-tight">DocChat</span>
      </div>
      <div className="card glow-border spotlight enter rounded-3xl p-6 shadow-2xl sm:p-8">
      <h1 className="text-3xl font-semibold tracking-tight">{isSignup ? "Create your account" : "Sign in"}</h1>
      <p className="mt-1 text-sm text-zinc-600">
        {isSignup ? "Your documents are private to your account." : "Welcome back."}
      </p>
      {expired && !isSignup && (
        <p role="status" className="enter mt-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          Your session ended. Please sign in again.
        </p>
      )}
      <form onSubmit={onSubmit} className="stagger mt-6 space-y-4" noValidate>
        <label className="block">
          <span className="text-sm font-medium">Email</span>
          <input
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="field mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 outline-none"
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

        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="mt-0.5 h-4 w-4 accent-zinc-900" />
          <span>
            Keep me signed in
            <span className="block text-xs text-zinc-500">
              {remember ? "For 30 days on this device. Don't use on a shared computer." : "You'll be signed out when you close the browser."}
            </span>
          </span>
        </label>

        {error && (
          <p key={error} role="alert" className="shake rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={busy}
          className="btn btn-primary w-full px-3 py-2.5 disabled:opacity-60"
        >
          {busy ? (
            <>
              <Spinner /> Please wait…
            </>
          ) : signedIn ? (
            <>
              <SuccessCheck /> {isSignup ? "Account created" : "Signed in"}
            </>
          ) : isSignup ? (
            "Create account"
          ) : (
            "Sign in"
          )}
        </button>
      </form>
      </div>
      <p className="enter mt-6 text-center text-sm text-zinc-600">
        {isSignup ? "Already have an account? " : "New here? "}
        <Link href={isSignup ? "/login" : "/signup"} className="link font-medium text-zinc-900">
          {isSignup ? "Sign in" : "Create an account"}
        </Link>
      </p>
      </div>
    </main>
  );
}

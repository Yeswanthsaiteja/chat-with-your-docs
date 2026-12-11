"use client";

import { useCallback, useEffect, useState } from "react";
import type { SessionDto, SessionsResponse } from "@app/shared";
import { apiFetch, errorMessage } from "@/lib/api";
import { SkeletonRows, Spinner } from "./ui";

const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

/** "5 minutes ago", "yesterday", "3 weeks ago". */
function ago(iso: string): string {
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["second", 60],
    ["minute", 60],
    ["hour", 24],
    ["day", 7],
    ["week", 4.35],
    ["month", 12],
  ];
  let value = seconds;
  for (const [unit, size] of steps) {
    if (Math.abs(value) < size) return unit === "second" ? "just now" : RELATIVE.format(Math.round(value), unit);
    value /= size;
  }
  return RELATIVE.format(Math.round(value), "year");
}

/** Settings → Where you're signed in. Ending the current session is a sign-out. */
export function ActiveSessions({ onSignedOut }: { onSignedOut: () => void }) {
  const [sessions, setSessions] = useState<SessionDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiFetch("/auth/sessions");
      if (!r.ok) return setError(await errorMessage(r));
      setSessions(((await r.json()) as SessionsResponse).sessions);
      setError(null);
    } catch {
      setError("Couldn't load your sign-ins.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function end(target: SessionDto | "others") {
    setBusy(target === "others" ? "others" : target.id);
    setError(null);
    try {
      const r = await apiFetch(target === "others" ? "/auth/sessions" : `/auth/sessions/${target.id}`, { method: "DELETE" });
      if (r.status === 401 || (target !== "others" && target.current && r.ok)) return onSignedOut();
      // 404: that session already ended (expired or signed out elsewhere); the reload shows it gone.
      if (!r.ok && r.status !== 404) setError(await errorMessage(r));
      await load();
    } catch {
      setError("Couldn't reach the server. Nothing was signed out.");
    } finally {
      setBusy(null);
    }
  }

  if (sessions === null) {
    return error ? (
      <p className="text-sm text-red-700">
        {error}{" "}
        <button onClick={() => void load()} className="link">
          Retry
        </button>
      </p>
    ) : (
      <SkeletonRows rows={2} label="Loading your sign-ins…" />
    );
  }

  const others = sessions.filter((s) => !s.current).length;

  return (
    <div className="space-y-3">
      <ul className="stagger divide-y divide-zinc-100 overflow-hidden rounded-xl border border-zinc-200 bg-white/60" aria-label="Signed-in browsers">
        {sessions.map((s) => (
          <li key={s.id} className="row-hover flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0 text-sm">
              <p className="font-medium">
                {s.device ?? "Unknown device"}
                {s.current && (
                  <span className="ml-2 inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                    <span className="pulse-dot h-1.5 w-1.5 rounded-full bg-emerald-700" aria-hidden />
                    This browser
                  </span>
                )}
              </p>
              <p className="text-xs text-zinc-500">
                {s.current ? "Active now" : `Last active ${ago(s.lastSeenAt)}`} · signed in {ago(s.createdAt)}
                {s.remember ? " · kept signed in" : ""}
              </p>
            </div>
            <button
              onClick={() => void end(s)}
              disabled={busy !== null}
              className="btn btn-ghost shrink-0 px-2.5 py-1 text-xs disabled:opacity-50"
              aria-label={s.current ? "Sign out of this browser" : `Sign out ${s.device ?? "unknown device"}`}
            >
              {busy === s.id ? (
                <>
                  <Spinner className="h-3 w-3" /> Signing out…
                </>
              ) : (
                "Sign out"
              )}
            </button>
          </li>
        ))}
      </ul>
      {others > 0 && (
        <button
          onClick={() => void end("others")}
          disabled={busy !== null}
          className="link text-sm text-red-700 disabled:opacity-50"
        >
          {busy === "others" ? "Signing out…" : `Sign out ${others} other browser${others === 1 ? "" : "s"}`}
        </button>
      )}
      {error && (
        <p key={error} role="alert" className="shake text-sm text-red-700">
          {error}
        </p>
      )}
      <p className="text-xs text-zinc-500">
        Don&apos;t recognise one? Sign it out and change your password.
      </p>
    </div>
  );
}

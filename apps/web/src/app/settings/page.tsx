"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { UserDto } from "@app/shared";
import { ActiveSessions } from "@/components/ActiveSessions";
import { ChangePasswordForm } from "@/components/ChangePasswordForm";
import { DeleteAccountForm } from "@/components/DeleteAccountForm";
import { apiFetch } from "@/lib/api";

export default function SettingsPage() {
  const router = useRouter();
  const [user, setUser] = useState<UserDto | null>(null);
  // Bumped after a password change, which signs out other browsers, so the list reloads.
  const [sessionsKey, setSessionsKey] = useState(0);

  useEffect(() => {
    document.title = "Settings · DocChat";
    apiFetch("/auth/me")
      .then(async (r) => (r.ok ? setUser(((await r.json()) as { user: UserDto }).user) : router.replace("/login")))
      .catch(() => router.replace("/login"));
  }, [router]);

  if (!user) return <main className="p-8 text-sm text-zinc-500">Loading…</main>;

  return (
    <main className="mx-auto max-w-xl space-y-8 px-4 py-8">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Settings</h1>
        <Link href="/app" className="text-sm text-zinc-600 hover:underline">
          ← Back to documents
        </Link>
      </div>
      <section className="space-y-1">
        <h2 className="font-medium">Account</h2>
        <p className="text-sm text-zinc-600">
          Signed in as <strong className="break-all">{user.email}</strong>
        </p>
      </section>
      <section className="space-y-3 rounded-lg border border-zinc-200 p-4">
        <h2 className="font-medium">Change password</h2>
        <ChangePasswordForm email={user.email} onChanged={() => setSessionsKey((k) => k + 1)} />
      </section>
      <section className="space-y-3 rounded-lg border border-zinc-200 p-4">
        <h2 className="font-medium">Where you&apos;re signed in</h2>
        <ActiveSessions key={sessionsKey} onSignedOut={() => router.replace("/login")} />
      </section>
      <section className="space-y-3 rounded-lg border border-red-200 p-4">
        <h2 className="font-medium text-red-700">Delete account</h2>
        <DeleteAccountForm email={user.email} onDeleted={() => router.replace("/signup")} />
      </section>
    </main>
  );
}

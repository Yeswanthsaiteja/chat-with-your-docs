"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { UserDto } from "@app/shared";
import { ActiveSessions } from "@/components/ActiveSessions";
import { AppearanceSetting } from "@/components/AppearanceSetting";
import { ChangePasswordForm } from "@/components/ChangePasswordForm";
import { DeleteAccountForm } from "@/components/DeleteAccountForm";
import { BrandMark, LoadingScreen } from "@/components/ui";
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

  if (!user) return <LoadingScreen />;

  return (
    <main className="stagger mx-auto max-w-xl space-y-6 px-4 py-10">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <BrandMark size="sm" />
          <h1 className="text-3xl font-semibold tracking-tight">Settings</h1>
        </div>
        <Link href="/app" className="group rounded-md px-1.5 py-1 text-sm text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900">
          <span className="inline-block transition-transform duration-200 group-hover:-translate-x-0.5">←</span> Back to documents
        </Link>
      </div>
      <section className="card spotlight glow-hover space-y-1 p-5">
        <h2 className="font-medium">Account</h2>
        <p className="text-sm text-zinc-600">
          Signed in as <strong className="break-all">{user.email}</strong>
        </p>
      </section>
      <section className="card spotlight glow-hover space-y-3 p-5">
        <h2 className="font-medium">Appearance</h2>
        <AppearanceSetting />
      </section>
      <section className="card spotlight glow-hover space-y-3 p-5">
        <h2 className="font-medium">Change password</h2>
        <ChangePasswordForm email={user.email} onChanged={() => setSessionsKey((k) => k + 1)} />
      </section>
      <section className="card spotlight glow-hover space-y-3 p-5">
        <h2 className="font-medium">Where you&apos;re signed in</h2>
        <ActiveSessions key={sessionsKey} onSignedOut={() => router.replace("/login")} />
      </section>
      <section className="card spotlight space-y-3 border-red-200 p-5">
        <h2 className="font-medium text-red-700">Delete account</h2>
        <DeleteAccountForm email={user.email} onDeleted={() => router.replace("/signup")} />
      </section>
    </main>
  );
}

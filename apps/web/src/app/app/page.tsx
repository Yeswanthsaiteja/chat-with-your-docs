"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { UserDto } from "@app/shared";
import { apiFetch } from "@/lib/api";

/** Signed-in shell. Documents and chat arrive in later milestones. */
export default function AppPage() {
  const router = useRouter();
  const [user, setUser] = useState<UserDto | null>(null);

  useEffect(() => {
    apiFetch("/auth/me")
      .then(async (r) => {
        if (r.status === 401) return router.replace("/login");
        if (r.ok) setUser(((await r.json()) as { user: UserDto }).user);
      })
      .catch(() => router.replace("/login"));
  }, [router]);

  async function logout() {
    await apiFetch("/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login");
  }

  if (!user) return <main className="p-8 text-sm text-zinc-500">Loading…</main>;

  return (
    <main className="mx-auto max-w-3xl px-4 py-8">
      <header className="flex items-center justify-between border-b border-zinc-200 pb-4">
        <h1 className="text-lg font-semibold">DocChat</h1>
        <div className="flex items-center gap-3 text-sm">
          <span className="text-zinc-600">{user.email}</span>
          <button onClick={logout} className="rounded-md border border-zinc-300 px-3 py-1 hover:bg-zinc-50">
            Sign out
          </button>
        </div>
      </header>
      <p className="mt-8 text-zinc-600">You&apos;re signed in. Document upload and chat are coming next.</p>
    </main>
  );
}

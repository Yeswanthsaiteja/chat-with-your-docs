"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { LoadingScreen } from "@/components/ui";
import { apiFetch } from "@/lib/api";

/** Entry point: signed-in users go to the app, everyone else to sign-in. */
export default function Home() {
  const router = useRouter();
  useEffect(() => {
    apiFetch("/auth/me")
      .then((r) => router.replace(r.ok ? "/app" : "/login"))
      .catch(() => router.replace("/login"));
  }, [router]);
  return <LoadingScreen />;
}

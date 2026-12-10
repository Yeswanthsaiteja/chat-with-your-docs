"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";

export default function Home() {
  const [status, setStatus] = useState<"checking" | "ok" | "down">("checking");

  useEffect(() => {
    apiFetch("/health")
      .then((r) => setStatus(r.ok ? "ok" : "down"))
      .catch(() => setStatus("down"));
  }, []);

  return (
    <main className="mx-auto max-w-xl px-4 py-24">
      <h1 className="text-2xl font-semibold">DocChat</h1>
      <p className="mt-2 text-zinc-600">Chat with your own documents. Every answer cites its source.</p>
      <p className="mt-8 text-sm">
        API:{" "}
        <span className={status === "ok" ? "text-emerald-700" : status === "down" ? "text-red-700" : "text-zinc-500"}>
          {status}
        </span>
      </p>
    </main>
  );
}

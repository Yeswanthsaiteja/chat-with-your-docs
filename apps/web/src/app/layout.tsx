import type { Metadata } from "next";
import { connection } from "next/server";
import "./globals.css";

export const metadata: Metadata = {
  title: "DocChat",
  description: "Ask questions about your own documents, with verified citations.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Render per request so Next can put the CSP nonce (from src/proxy.ts) on its inline scripts.
  await connection();
  return (
    <html lang="en">
      <body className="min-h-screen bg-white text-zinc-900 antialiased">{children}</body>
    </html>
  );
}

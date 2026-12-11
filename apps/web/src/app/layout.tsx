import type { Metadata } from "next";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { Backdrop } from "@/components/Backdrop";
import { Effects } from "@/components/Effects";
import { parseTheme, THEME_COOKIE } from "@/lib/theme";
import "./globals.css";

export const metadata: Metadata = {
  title: "DocChat",
  description: "Ask questions about your own documents, with verified citations.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Render per request so Next can put the CSP nonce (from src/proxy.ts) on its inline scripts.
  await connection();
  // The Appearance choice from Settings; "system" leaves it to prefers-color-scheme.
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <html lang="en" data-theme={theme === "system" ? undefined : theme}>
      <body className="min-h-screen bg-white text-zinc-900 antialiased">
        <Backdrop />
        <Effects />
        {children}
      </body>
    </html>
  );
}

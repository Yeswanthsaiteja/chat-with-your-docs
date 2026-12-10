import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // The shared package ships TypeScript source.
  transpilePackages: ["@app/shared"],
  poweredByHeader: false,
  // Strict Content-Security-Policy and the rest of the hardening headers land in milestone (j).
};

export default nextConfig;

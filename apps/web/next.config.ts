import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // The shared package ships TypeScript source.
  transpilePackages: ["@app/shared"],
  poweredByHeader: false,
  // The Content-Security-Policy and other security headers are set per request in src/proxy.ts.
};

export default nextConfig;

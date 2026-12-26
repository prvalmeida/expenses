import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Emit a self-contained server bundle so the runtime image ships only the
  // traced dependencies instead of the full node_modules tree.
  output: 'standalone',
  // pdfjs-dist imports its worker by relative path at runtime; keeping it external
  // prevents the bundler from inlining it and breaking that lookup.
  serverExternalPackages: ['pdfjs-dist'],
};

export default nextConfig;

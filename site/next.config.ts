import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // This app lives in a subdirectory of the guesswork repo, which has its
  // own package-lock.json at the repo root; pin the workspace root so
  // Turbopack doesn't try to guess it. It's the repo root rather than this
  // directory because `src/lib/model-client.ts` imports the plugin's own
  // Groq transport from `../src/groq.ts`. Packages still resolve from
  // `site/node_modules`; the repo root's are never installed for this build.
  turbopack: {
    root: path.resolve(__dirname, ".."),
  },
  outputFileTracingRoot: path.resolve(__dirname, ".."),
};

export default nextConfig;

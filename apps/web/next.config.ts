import { existsSync, readFileSync } from "node:fs";
import { withSentryConfig } from "@sentry/nextjs/config";
import path from "node:path";
import { parseEnv } from "node:util";
import type { NextConfig } from "next";

// Next only reads .env files from apps/web. Also take NEXT_PUBLIC_* values from the
// repository-root .env (the one the README tells you to create). Values already set
// in the environment, or in apps/web/.env*, win. Docker builds pass build args instead.
const rootEnv = path.resolve(__dirname, "..", "..", ".env");
if (existsSync(rootEnv)) {
  for (const [key, value] of Object.entries(parseEnv(readFileSync(rootEnv, "utf8")))) {
    if (key.startsWith("NEXT_PUBLIC_") && process.env[key] === undefined) process.env[key] = value;
  }
}

// Tailwind is processed through PostCSS (postcss.config.mjs), which works for
// both webpack builds and Turbopack dev.
const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
};

// With a Sentry token at build time, upload source maps so browser stack traces are
// readable, then delete them: they are never served. SENTRY_ORG, SENTRY_PROJECT and
// (self-hosted) SENTRY_URL are read from the environment. A failed upload only warns.
export default process.env.SENTRY_AUTH_TOKEN
  ? withSentryConfig(nextConfig, {
      silent: !process.env.CI,
      telemetry: false,
      sourcemaps: { deleteSourcemapsAfterUpload: true },
      errorHandler: (error) => console.warn(`Source maps were not uploaded: ${error.message}`),
    })
  : nextConfig;

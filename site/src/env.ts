import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";

/**
 * `@t3-oss/env-core`, not `env-nextjs`: the `NEXT_PUBLIC_*` vars below are
 * only read on the server (the Umami tag) or straight from `process.env`
 * (`instrumentation-client.ts`), so the Next.js wrapper's
 * literal-runtimeEnv-listing dance doesn't apply here.
 *
 * `TYPESAFE_API_KEY` and `GROQ_API_KEY` are optional at the schema level on purpose: this file
 * loads at module scope, so a required var here would crash the entire site
 * -- including static pages -- in any environment where they aren't set (a
 * fresh clone, a preview deploy without secrets configured yet). The
 * terminal playground's route handler re-checks for them at request time and
 * falls back to the local deterministic demo when both are missing, rather than
 * failing the request. Matches the same reasoning as dukkani's `aiModule`.
 */
export const env = createEnv({
  server: {
    TYPESAFE_API_KEY: z.string().min(1).optional(),
    GROQ_API_KEY: z.string().min(1).optional(),
    GLITCHTIP_DSN: z.url().optional(),
    OBS_ENVIRONMENT: z.enum(["production", "staging", "preview", "development"]).optional(),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
    OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
    OTEL_SERVICE_NAME: z.string().optional(),
  },
  clientPrefix: "NEXT_PUBLIC_",
  client: {
    NEXT_PUBLIC_UMAMI_URL: z.url().optional(),
    NEXT_PUBLIC_UMAMI_WEBSITE_ID: z.string().optional(),
    NEXT_PUBLIC_GLITCHTIP_DSN: z.url().optional(),
  },
  runtimeEnv: process.env,
  emptyStringAsUndefined: true,
  skipValidation: process.env.SKIP_ENV_VALIDATION === "true" || process.env.NODE_ENV === "test",
});

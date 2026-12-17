# guesswork.findmalek.com

The marketing/landing page for [guesswork](../README.md) — a Next.js (App
Router, TypeScript, Tailwind) app scaffolded with `create-next-app`, living
in this directory so the main repo doesn't need a second one wired up.

## Develop

```sh
npm install
npm run dev      # http://localhost:3000
npm run build    # production build
npm run lint
```

## What's here

- Hero, an interactive terminal playground, a feature grid, and a footer —
  see `src/components/`.
- `src/lib/suggest-core.ts` is ported as-is from the repo root's
  `src/suggest.ts` (the parts with no Node-only APIs: `selectCandidates()`
  and `pickSuggestion()`). `src/lib/fake-rank.ts` is the deterministic
  scoring stand-in used in place of a real AI call in the playground — read
  the comment at the top of that file for exactly what's real and what's
  fabricated.
- `src/lib/fake-history.ts` is a curated, fabricated command history, not
  fetched from anywhere.

## Environment

Every variable in `src/env.ts` is optional, so a fresh clone builds and runs
with none of them set.

- `TYPESAFE_API_KEY`: lets `/api/suggest` rank the playground's fuzzy
  matches with the real Jev model. First choice when set.
- `GROQ_API_KEY`: used when `TYPESAFE_API_KEY` isn't set. Ranks with the
  plugin's own Groq transport (`../src/groq.ts`, imported as is) with
  `openai/gpt-oss-120b`, a general-purpose model, not Jev, and the caption
  names it that way. The plugin's default `openai/gpt-oss-20b` failed Groq's
  schema check on every playground request, see `src/lib/model-client.ts`.
- With neither, the playground uses `fakeSuggest()` and its caption says it's
  in demo mode. It asks `GET /api/suggest` (`{ live, rankedBy }`) at runtime,
  so this works for a static page whose env is only set at runtime. A dead
  key or provider error also flips it to demo mode.
- `GLITCHTIP_DSN`, `NEXT_PUBLIC_GLITCHTIP_DSN`, `NEXT_PUBLIC_UMAMI_*`,
  `OTEL_*`, `OBS_ENVIRONMENT`: error tracking, analytics and tracing.

Model calls are rate limited in `src/lib/rate-limiter.ts`: 30 requests a
minute per IP, plus 20 provider calls a minute and 3000 a day across all
visitors. Answers are cached for an hour per typed text (the history is
fixed, so they don't go stale), concurrent identical requests share one
call, and neither counts toward the provider budget. The SDK's retries are
off. After a provider error response (not one generation missing the schema,
and timeouts only after 3 in a row) the demo stays in demo mode for a minute, still serving
cached answers.

## Deploying

Live at https://guesswork.findmalek.com, self-hosted with Dokploy, built from
this directory.

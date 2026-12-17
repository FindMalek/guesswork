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
  matches with the real Jev model. Without it the playground uses
  `fakeSuggest()` and its caption says the live model is off on that deploy
  (it asks `GET /api/suggest` at runtime, so this works for a static page
  whose env is only set at runtime).
- `GLITCHTIP_DSN`, `NEXT_PUBLIC_GLITCHTIP_DSN`, `NEXT_PUBLIC_UMAMI_*`,
  `OTEL_*`, `OBS_ENVIRONMENT`: error tracking, analytics and tracing.

## Deploying

Live at https://guesswork.findmalek.com, self-hosted with Dokploy, built from
this directory.

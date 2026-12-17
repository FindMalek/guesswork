import { NextResponse } from "next/server";
import { z } from "zod";
import { FAKE_HISTORY } from "@/lib/fake-history";
import { suggestRateLimiters } from "@/lib/rate-limiter";
import { pickSuggestion, selectCandidates, type Suggestion } from "@/lib/suggest-core";
import { activeRanker, rankWithModel } from "@/lib/model-client";

/**
 * Real model ranking for the landing-page terminal playground (Jev via
 * TypeSafe, else the plugin's Groq provider; see `model-client.ts`), kept
 * behind a server route so neither key ever reaches the browser. Always
 * ranks against the fixed, fabricated `FAKE_HISTORY` -- never anything from
 * the request -- since this is a public demo, not a place to accept
 * arbitrary user data.
 *
 * Every fallback path (rate limit, no credentials, provider error) returns
 * `ok: false` with a `reason` rather than a non-2xx status, so the client
 * has one shape to branch on before falling back to the local deterministic
 * demo (`fake-rank.ts`) instead of needing separate HTTP-error handling.
 */

// The page itself is static, so whether this deploy has a key can't be baked
// in at build time (Dokploy sets runtime env only). The playground asks here
// on mount so its caption names what really ranks it, or says demo mode.
export const dynamic = "force-dynamic";

export function GET() {
  const ranker = activeRanker();
  return NextResponse.json(
    { live: ranker !== undefined, rankedBy: ranker?.label },
    { headers: { "Cache-Control": "no-store" } },
  );
}

// Every request ranks `typed` against the same fixed `FAKE_HISTORY`, so a
// model answer for a given `typed` stays valid; caching it means the preset
// chips and common prefixes everyone types cost one provider call per hour,
// not one per visitor. Only successful model answers are stored. Bounded so
// a flood of distinct strings can't grow it without limit (oldest evicted).
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
const answerCache = new Map<string, { expires: number; suggestion: Suggestion | null }>();

function cachedAnswer(typed: string): { suggestion: Suggestion | null } | undefined {
  const hit = answerCache.get(typed);
  if (!hit) return undefined;
  if (Date.now() > hit.expires) {
    answerCache.delete(typed);
    return undefined;
  }
  return hit;
}

function cacheAnswer(typed: string, suggestion: Suggestion | null) {
  answerCache.delete(typed);
  if (answerCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = answerCache.keys().next().value;
    if (oldest !== undefined) answerCache.delete(oldest);
  }
  answerCache.set(typed, { expires: Date.now() + CACHE_TTL_MS, suggestion });
}

const RequestBody = z.object({
  typed: z.string().min(1).max(100),
});

export async function POST(request: Request) {
  const identifier = suggestRateLimiters.perIp.getIdentifier(request.headers);
  if (!suggestRateLimiters.perIp.check(identifier).success) {
    return NextResponse.json({ ok: false, reason: "rate_limited" as const });
  }

  const parsed = RequestBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, reason: "invalid_request" as const }, { status: 400 });
  }

  const { typed } = parsed.data;
  const { mode, candidates } = selectCandidates(typed, FAKE_HISTORY);

  if (candidates.length === 0) {
    return NextResponse.json({ ok: true, suggestion: null, mode });
  }

  // A single literal prefix match needs no model judgment -- mirrors the
  // short-circuit in the real `suggest()`, saves a request, and (checked
  // before credentials, unlike everything below) works even without a
  // configured key, exactly like the real plugin never touching its client
  // for this case either.
  if (mode === "prefix" && candidates.length === 1) {
    const only = candidates[0]!;
    const suggestion: Suggestion = { command: only.command, score: 1, isPrefix: true };
    return NextResponse.json({ ok: true, suggestion, mode });
  }

  const ranker = activeRanker();
  if (!ranker) {
    return NextResponse.json({ ok: false, reason: "unconfigured" as const });
  }

  const cached = cachedAnswer(typed);
  if (cached) {
    return NextResponse.json({
      ok: true,
      suggestion: cached.suggestion,
      mode,
      source: "model" as const,
      rankedBy: ranker.label,
    });
  }

  // Checked only when a provider call is about to happen, so cache hits and
  // the single-prefix shortcut above never spend the shared budget.
  if (
    !suggestRateLimiters.providerPerMinute.check("all").success ||
    !suggestRateLimiters.providerPerDay.check("all").success
  ) {
    return NextResponse.json({ ok: false, reason: "rate_limited" as const });
  }

  try {
    const { ranked, hasCompletion } = await rankWithModel(ranker.provider, typed, candidates);
    const suggestion = pickSuggestion({ mode, hasCompletion, ranked }) ?? null;
    cacheAnswer(typed, suggestion);
    return NextResponse.json({ ok: true, suggestion, mode, source: "model" as const, rankedBy: ranker.label });
  } catch {
    // Provider timeout, network error, or API error -- degrade rather than
    // surface a broken demo.
    return NextResponse.json({ ok: false, reason: "provider_error" as const });
  }
}

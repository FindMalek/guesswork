import "server-only";
import { choice, noul, TypeSafeClient } from "@typesafe-ai/sdk";
// The zsh plugin's own Groq transport, imported rather than copied, so the
// playground's Groq path sends the same prompt and schema `guesswork` sends
// with `GROQ_API_KEY` set (only the model differs, see GROQ_MODEL).
// next.config.ts widens the Turbopack root to allow this.
import { groqFetch } from "../../../src/groq";
import type { Candidate, Suggestion } from "./suggest-core";
import { env } from "@/env";

/**
 * Real model call for the terminal playground -- the request shape (the
 * Choice + Noul pair, the prompt text, the field names) is copied verbatim
 * from `src/suggest.ts` at the repo root, which is what the actual zsh
 * plugin sends. `selectCandidates`/`pickSuggestion` (ported in
 * `suggest-core.ts`) already handle everything that's an exact rule; this
 * module only owns the network call itself. Keep this in sync by hand if
 * `src/suggest.ts`'s request shape ever changes.
 *
 * Provider order mirrors `buildClient()` in `src/cli.ts`, minus the two
 * this deploy has no credentials for: TypeSafe (the real Jev model) when
 * `TYPESAFE_API_KEY` is set, else Groq when `GROQ_API_KEY` is set. Groq runs
 * a general-purpose chat model on the same task, not Jev, and `label` says
 * so wherever the caption names the ranker.
 */

const MAX_COMMAND_CHARS = 240;

// Not the plugin's `DEFAULT_GROQ_MODEL` (`openai/gpt-oss-20b`): against this
// exact request (full fake history, fuzzy mode) Groq rejected 6 of 6 20b
// answers with "Generated JSON does not match the expected schema".
// `openai/gpt-oss-120b` passed 5 of 6 and ranked sensibly (~3.7s, ~2.7K
// tokens); `qwen/qwen3.8-27b`, the third strict-mode model, never failed but
// ranked badly (`gst` => `ls -la`). Measured 2026-12-17, see #46 / #47.
const GROQ_MODEL = "openai/gpt-oss-120b";
const REQUEST_TIMEOUT_MS = 8000;
// gpt-oss-120b averaged ~3.7s on this request; a timeout cools the demo down
// for everyone, so give the slow tail room.
const GROQ_TIMEOUT_MS = 12000;
// The SDK retries 408/429/5xx twice by default, which would turn one counted
// call into three upstream requests against a key other apps share, and keep
// a visitor waiting ~25s. The playground falls back instantly instead.
const NO_RETRIES = { maxRetries: 0 };

export type Provider = "typesafe" | "groq";

export interface Ranker {
  provider: Provider;
  /** Human-readable name of what ranks the suggestions, shown in the caption. */
  label: string;
}

/** Which provider this deploy ranks with, or undefined when it has no key for any. */
export function activeRanker(): Ranker | undefined {
  if (env.TYPESAFE_API_KEY) return { provider: "typesafe", label: "the real Jev model" };
  if (env.GROQ_API_KEY) return { provider: "groq", label: `${GROQ_MODEL} on Groq` };
  return undefined;
}

let client: { provider: Provider; client: TypeSafeClient } | undefined;

/** Lazily constructed so a missing key doesn't throw at module load. */
function getClient(provider: Provider): TypeSafeClient {
  if (client?.provider === provider) return client.client;
  const built =
    provider === "typesafe"
      ? new TypeSafeClient({
          apiKey: env.TYPESAFE_API_KEY,
          timeout: REQUEST_TIMEOUT_MS,
          retry: NO_RETRIES,
          logLevel: "error",
        })
      : new TypeSafeClient({
          apiKey: env.GROQ_API_KEY,
          baseURL: "https://api.groq.com/openai/v1",
          // Without this the SDK sends its own default, `jev-latest`, and
          // `groqFetch` forwards it to Groq, which has no such model.
          defaultModel: GROQ_MODEL,
          timeout: GROQ_TIMEOUT_MS,
          retry: NO_RETRIES,
          logLevel: "error",
          fetch: groqFetch({ apiKey: env.GROQ_API_KEY! }),
        });
  client = { provider, client: built };
  return built;
}

function displayCommand(command: string): string {
  const oneLine = command.replaceAll("\n", "\\n");
  return oneLine.length > MAX_COMMAND_CHARS ? oneLine.slice(0, MAX_COMMAND_CHARS - 1) + "…" : oneLine;
}

function buildRequest(typed: string, candidates: readonly Candidate[]) {
  const recent = candidates.map((c) => `${c.id}| ${displayCommand(c.command)}`).join("\n");

  const state = { typed_so_far: typed, recent_commands: recent };
  const criteria = Object.fromEntries(candidates.map((c) => [c.id, null])) as Record<string, null>;

  const questions = {
    completion: choice(
      {
        question:
          "The user is typing a command at a zsh prompt and has typed `typed_so_far` so far. Which command in `recent_commands` are they most likely in the middle of typing?",
        context:
          "`recent_commands` lists the user's most recently run shell commands, one per line as `<id>| <command>`, most recent first. The chosen command will be shown as an inline autosuggestion the user can accept with one keystroke, so pick the command they most plausibly want to run again given what they have typed.",
        how_to_rank: [
          "Best: the command starts with exactly the characters in `typed_so_far`, in the same order.",
          "Next: `typed_so_far` is an abbreviation of the command (the first letters of its words, e.g. `gst` for `git status`, or `dc` for `docker compose`), or it appears as a contiguous substring of the command.",
          "Next: the command uses the tool or performs the action that `typed_so_far` names, even if spelled differently.",
          "When several commands fit equally well, prefer the more recent one (the lower id number).",
        ],
      },
      criteria,
    ),
    has_completion: noul(
      "Does at least one command in `recent_commands` plausibly complete what the user has typed in `typed_so_far`?",
      {
        true: "Some listed command starts with `typed_so_far`, or `typed_so_far` is clearly an abbreviation or fragment of one of the listed commands.",
        false: "`typed_so_far` does not match the beginning, an abbreviation, or a fragment of any listed command; the user is typing something not in the list.",
      },
    ),
  };

  return { state, questions };
}

export interface ModelRankResult {
  ranked: Suggestion[];
  hasCompletion: number;
}

/** Ranks `candidates` against `typed` with `provider`. Throws on timeout/network/API error -- the caller decides the fallback. */
export async function rankWithModel(
  provider: Provider,
  typed: string,
  candidates: readonly Candidate[],
): Promise<ModelRankResult> {
  const { state, questions } = buildRequest(typed, candidates);
  const response = await getClient(provider).systemOne({ state, questions });

  const probabilities = response.answers.completion.probabilities;
  const ranked = candidates
    .map((c) => ({
      command: c.command,
      score: probabilities[c.id] ?? 0,
      isPrefix: c.command.startsWith(typed),
    }))
    .sort((a, b) => b.score - a.score);

  return { ranked, hasCompletion: response.answers.has_completion.noul };
}

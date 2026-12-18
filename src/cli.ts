#!/usr/bin/env node
import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TypeSafeClient } from "@typesafe-ai/sdk";
import { anthropicFetch, DEFAULT_ANTHROPIC_MODEL } from "./anthropic.ts";
import { cloudflareFetch } from "./cloudflare.ts";
import { DEFAULT_GROQ_MODEL, groqFetch } from "./groq.ts";
import { readHistoryFile, recentCommands } from "./history.ts";
import { projectScriptCandidates } from "./project-scripts.ts";
import { pickSuggestion, selectCandidates, suggest, type Gates, type Suggestion } from "./suggest.ts";

const HELP = `guesswork-suggest: rank recent zsh history entries as completions for typed text

Usage: guesswork-suggest --buffer <text> [options]

Options:
  -b, --buffer <text>     What the user has typed so far (required)
      --history <path>    History file (default: $HISTFILE or ~/.zsh_history)
      --limit <n>         Recent distinct commands to consider (default: 100)
      --min-chars <n>     Do nothing when the buffer is shorter (default: 2)
      --threshold <p>     Fuzzy mode: min has_completion probability to suggest (default: 0.5)
      --min-score <p>     Fuzzy mode: min score of the top candidate to suggest (default: 0.3)
      --strong-score <p>  Fuzzy mode: a top score this high overrides --threshold (default: 0.9)
      --jev-only          Never narrow to literal prefix matches; Jev ranks all entries
      --model <name>      Model override (TypeSafe: Jev version, ignored on Cloudflare; Anthropic/Groq: chat model)
      --timeout <ms>      Request timeout per attempt (default: 8000)
      --json              Print the full ranked result as JSON
      --list [n]          Print the top n candidates with scores (default: 10)
      --list-candidates   Print the candidate list that would be sent, then exit
                           (no network request, no credentials required)
  -h, --help

When some history entries start with the typed text ("prefix mode"), only those
are sent to Jev for ranking and the top one is always suggested. Otherwise
("fuzzy mode") every recent entry is ranked and a suggestion is only made when
the top score is at least --min-score and either has_completion is at least
--threshold or the top score is at least --strong-score.

Besides shell history, candidates also include commands you've never actually
run: package.json scripts (as \`npm run <name>\` / \`pnpm <name>\` / \`yarn <name>\`
/ \`bun run <name>\`, detected from the package.json's own "packageManager"
field or the nearest lockfile) and Makefile targets (as \`make <target>\`), read
from the nearest ancestor of the current directory that has either file. Set
GUESSWORK_PROJECT_SCRIPTS=0 to turn this off.

Default output (consumed by the zsh plugin) is empty when there is nothing to
suggest, otherwise a header line "<score> <has_completion> <prefix|replace|script>"
followed by the suggested command, which may span several lines. "script" means
the command came from package.json/Makefile, not something you've actually run.

Requires one of: TYPESAFE_API_KEY, CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN,
ANTHROPIC_API_KEY, or GROQ_API_KEY (fallbacks that substitute a real chat model
for Jev, not Jev itself — see the README). Run \`node src/setup.ts\` to configure
one interactively.`;

function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      buffer: { type: "string", short: "b" },
      history: { type: "string" },
      limit: { type: "string", default: "100" },
      "min-chars": { type: "string", default: "2" },
      threshold: { type: "string", default: "0.5" },
      "min-score": { type: "string", default: "0.3" },
      "strong-score": { type: "string", default: "0.9" },
      "jev-only": { type: "boolean", default: false },
      model: { type: "string" },
      timeout: { type: "string", default: "8000" },
      json: { type: "boolean", default: false },
      list: { type: "string" },
      "list-candidates": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(HELP + "\n");
    return Promise.resolve(0);
  }
  if (values.buffer === undefined) {
    process.stderr.write("guesswork-suggest: --buffer is required (see --help)\n");
    return Promise.resolve(2);
  }

  const typed = values.buffer;
  const historyPath = values.history ?? process.env.HISTFILE ?? join(homedir(), ".zsh_history");
  const historyCommands = recentCommands(readHistoryFile(historyPath), Number(values.limit));

  // Project scripts (package.json / Makefile) are additional candidates fed
  // into the exact same pipeline as history — not a separate question type.
  // A command already in history is dropped here so it isn't offered twice
  // (once as something you ran, once as something you merely could run);
  // history wins because a command you've actually typed is strictly more
  // informative than the mere fact that it exists as a script. Scripts are
  // appended after history, so ties in the model's ranking prompt (which
  // prefers the lower/more-recent id) favor history when both are plausible.
  const scripts = projectScriptsEnabled()
    ? projectScriptCandidates(process.cwd(), { exclude: new Set(historyCommands) })
    : [];
  const scriptCommands = new Set(scripts.map((s) => s.command));
  const commands = [...historyCommands, ...scripts.map((s) => s.command)];

  if (values["list-candidates"]) {
    const { mode, candidates } = selectCandidates(typed, commands, { prefixFilter: !values["jev-only"] });
    process.stdout.write(`typed: ${JSON.stringify(typed)}  mode: ${mode}  candidates: ${candidates.length}\n`);
    for (const c of candidates) {
      process.stdout.write(`  ${c.id}  ${scriptCommands.has(c.command) ? "[script] " : "[history]"}  ${oneLine(c.command)}\n`);
    }
    return Promise.resolve(0);
  }

  if (!hasCredentials()) {
    process.stderr.write(
      "guesswork-suggest: no credentials set (need TYPESAFE_API_KEY, CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN, ANTHROPIC_API_KEY, or GROQ_API_KEY)\n" +
        "run the setup wizard: node src/setup.ts\n",
    );
    return Promise.resolve(2);
  }

  const minChars = Number(values["min-chars"]);
  if (typed.trim().length < minChars) return Promise.resolve(0);

  return run({
    typed,
    commands,
    scriptCommands,
    gates: {
      threshold: Number(values.threshold),
      minScore: Number(values["min-score"]),
      strongScore: Number(values["strong-score"]),
    },
    prefixFilter: !values["jev-only"],
    model: values.model,
    timeoutMs: Number(values.timeout),
    json: values.json,
    list: values.list === undefined ? undefined : Number(values.list || "10"),
  });
}

/**
 * GUESSWORK_PROJECT_SCRIPTS=0 opts out. This is a per-invocation feature: each
 * keystroke starts a fresh `cli.ts` process (see zsh/guesswork.plugin.zsh), so
 * there's no persistent daemon to cache across invocations — every request
 * that enables this does one extra directory walk plus, at most, one
 * package.json read and one Makefile read (never both re-read twice within a
 * single run; see project-scripts.ts). That's cheap relative to the network
 * round-trip this CLI already makes, but the env var exists for anyone who
 * still notices latency, or who simply doesn't want their scripts suggested.
 * A real cross-invocation cache (e.g. a small file under mtime-based
 * invalidation) is a reasonable follow-up if this ever shows up in profiling
 * — deliberately not built here to avoid caching something unmeasured.
 */
function projectScriptsEnabled(): boolean {
  return process.env.GUESSWORK_PROJECT_SCRIPTS !== "0";
}

interface RunOptions {
  typed: string;
  commands: string[];
  scriptCommands: ReadonlySet<string>;
  gates: Gates;
  prefixFilter: boolean;
  model: string | undefined;
  timeoutMs: number;
  json: boolean;
  list: number | undefined;
}

function hasCredentials(): boolean {
  return Boolean(
    process.env.TYPESAFE_API_KEY ||
      (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN) ||
      process.env.ANTHROPIC_API_KEY ||
      process.env.GROQ_API_KEY,
  );
}

/**
 * Direct TypeSafe access takes priority, then Cloudflare, then Anthropic,
 * then Groq. Cloudflare hosts the same Jev model behind a different
 * transport (see cloudflare.ts); Anthropic and Groq each substitute a real
 * general-purpose chat model doing the same structured evaluation task
 * instead of Jev itself (see anthropic.ts/#1 and groq.ts/#11) — fallbacks
 * for people who'd rather not create a TypeSafe or Cloudflare account, not
 * equivalent models.
 */
export function buildClient(timeoutMs: number): TypeSafeClient {
  if (process.env.TYPESAFE_API_KEY) {
    return new TypeSafeClient({ timeout: timeoutMs, logLevel: "error" });
  }
  if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN) {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;
    return new TypeSafeClient({
      apiKey: apiToken,
      baseURL: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai`,
      timeout: timeoutMs,
      logLevel: "error",
      fetch: cloudflareFetch({ accountId, apiToken }),
    });
  }
  if (process.env.ANTHROPIC_API_KEY) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    return new TypeSafeClient({
      apiKey,
      baseURL: "https://api.anthropic.com",
      // Without it the SDK fills in its own `jev-latest` (#47).
      defaultModel: DEFAULT_ANTHROPIC_MODEL,
      timeout: timeoutMs,
      logLevel: "error",
      fetch: anthropicFetch({ apiKey }),
    });
  }
  const apiKey = process.env.GROQ_API_KEY!;
  return new TypeSafeClient({
    apiKey,
    baseURL: "https://api.groq.com/openai/v1",
    defaultModel: DEFAULT_GROQ_MODEL,
    timeout: timeoutMs,
    logLevel: "error",
    fetch: groqFetch({ apiKey, timeoutMs }),
  });
}

async function run(o: RunOptions): Promise<number> {
  const client = buildClient(o.timeoutMs);
  const started = performance.now();
  const result = await suggest(client, o.typed, o.commands, {
    prefixFilter: o.prefixFilter,
    ...(o.model ? { model: o.model } : {}),
  });
  const elapsedMs = Math.round(performance.now() - started);

  const top = pickSuggestion(result, o.gates);

  if (o.json) {
    process.stdout.write(
      JSON.stringify(
        {
          typed: o.typed,
          mode: result.mode,
          model: result.model,
          elapsedMs,
          usage: result.usage,
          hasCompletion: result.hasCompletion,
          suggestion: top ?? null,
          ranked: result.ranked,
        },
        null,
        2,
      ) + "\n",
    );
    return 0;
  }

  if (o.list !== undefined) {
    process.stdout.write(
      `typed: ${JSON.stringify(o.typed)}  mode: ${result.mode}  candidates: ${result.ranked.length}  ` +
        `has_completion: ${result.hasCompletion.toFixed(2)}  ${result.model || "(no request)"}  ${elapsedMs}ms  ` +
        `${result.usage.input_tokens}in/${result.usage.output_tokens}out\n`,
    );
    for (const s of result.ranked.slice(0, o.list)) {
      process.stdout.write(`  ${s.score.toFixed(3)}  ${suggestionKind(s, o.scriptCommands).padEnd(7)}  ${oneLine(s.command)}\n`);
    }
    process.stdout.write(top ? `suggest: ${oneLine(top.command)}\n` : "suggest: (nothing)\n");
    return 0;
  }

  if (top) process.stdout.write(formatForShell(top, result.hasCompletion, o.scriptCommands));
  return 0;
}

export type SuggestionKind = "prefix" | "replace" | "script";

/**
 * A script-sourced candidate has never actually been run by the user, unlike
 * a history-sourced one — that's a meaningfully different trust level, so it
 * gets its own kind rather than being folded into "replace". This takes
 * priority over prefix/replace: whether the typed text happens to be a
 * literal prefix of the script command doesn't change the fact that the
 * command itself is untried.
 */
export function suggestionKind(s: Suggestion, scriptCommands: ReadonlySet<string>): SuggestionKind {
  if (scriptCommands.has(s.command)) return "script";
  return s.isPrefix ? "prefix" : "replace";
}

export function formatForShell(s: Suggestion, hasCompletion: number, scriptCommands: ReadonlySet<string> = new Set()): string {
  return `${s.score.toFixed(3)} ${hasCompletion.toFixed(3)} ${suggestionKind(s, scriptCommands)}\n${s.command}`;
}

function oneLine(command: string): string {
  const flat = command.replaceAll("\n", "⏎ ");
  return flat.length > 100 ? flat.slice(0, 99) + "…" : flat;
}

// Only run when executed directly (`node src/cli.ts ...` / the `guesswork-suggest`
// bin), not when imported — e.g. by cli.test.ts, which exercises formatForShell()
// and suggestionKind() without wanting a real CLI invocation (argv parsing,
// process.exit) as a side effect of the import.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`guesswork-suggest: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildClient, formatForShell, suggestionKind } from "./cli.ts";
import { DEFAULT_ANTHROPIC_MODEL } from "./anthropic.ts";
import { DEFAULT_GROQ_MODEL } from "./groq.ts";
import { suggest } from "./suggest.ts";
import type { Suggestion } from "./suggest.ts";

const suggestion = (over: Partial<Suggestion> = {}): Suggestion => ({
  command: "pnpm db:migrate",
  score: 0.8,
  isPrefix: false,
  ...over,
});

test("suggestionKind: a candidate sourced from project scripts is 'script' even if it's also a literal prefix match", () => {
  const scripts = new Set(["pnpm db:migrate"]);
  assert.equal(suggestionKind(suggestion({ isPrefix: true }), scripts), "script");
  assert.equal(suggestionKind(suggestion({ isPrefix: false }), scripts), "script");
});

test("suggestionKind: falls back to prefix/replace for history-sourced candidates", () => {
  const scripts = new Set<string>();
  assert.equal(suggestionKind(suggestion({ isPrefix: true }), scripts), "prefix");
  assert.equal(suggestionKind(suggestion({ isPrefix: false }), scripts), "replace");
});

test("formatForShell's header line carries the 'script' kind for untried project-script commands", () => {
  const scripts = new Set(["pnpm db:migrate"]);
  const header = formatForShell(suggestion(), 0.9, scripts).split("\n")[0];
  assert.equal(header, "0.800 0.900 script");
});

test("formatForShell defaults to prefix/replace when no script set is given (back-compat)", () => {
  const header = formatForShell(suggestion({ isPrefix: true }), 0.9).split("\n")[0];
  assert.equal(header, "0.800 0.900 prefix");
});

for (const [provider, envKey, model] of [
  ["groq", "GROQ_API_KEY", DEFAULT_GROQ_MODEL],
  ["anthropic", "ANTHROPIC_API_KEY", DEFAULT_ANTHROPIC_MODEL],
] as const) {
  test(`the ${provider} client sends an explicit ${provider} model, not the SDK's jev-latest`, async (t) => {
    for (const key of ["TYPESAFE_API_KEY", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "ANTHROPIC_API_KEY", "GROQ_API_KEY"]) {
      const saved = process.env[key];
      delete process.env[key];
      t.after(() => {
        if (saved === undefined) delete process.env[key];
        else process.env[key] = saved;
      });
    }
    process.env[envKey] = "test-key";

    const sentModels: string[] = [];
    const answers = { completion: { C00: 1, C01: 0 }, has_completion: 1 };
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      sentModels.push(JSON.parse(String(init.body)).model);
      const reply =
        provider === "groq"
          ? { choices: [{ message: { content: JSON.stringify({ answers }) } }] }
          : { content: [{ type: "text", text: JSON.stringify({ answers }) }], usage: {} };
      return new Response(JSON.stringify(reply), { status: 200 });
    });

    await suggest(buildClient(1000), "gst", ["git status", "ls -la"]);

    assert.deepEqual(sentModels, [model]);
  });
}

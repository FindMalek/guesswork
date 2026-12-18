import { test } from "node:test";
import assert from "node:assert/strict";
import { groqFetch, DEFAULT_GROQ_MODEL } from "./groq.ts";

async function withStubbedFetch<T>(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<T>,
): Promise<{ result: T; calls: { url: string; init: RequestInit }[] }> {
  const calls: { url: string; init: RequestInit }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const record = { url: String(url), init: init ?? {} };
    calls.push(record);
    return handler(record.url, record.init);
  }) as typeof fetch;
  try {
    const result = await fn();
    return { result, calls };
  } finally {
    globalThis.fetch = original;
  }
}

const typeSafeRequestInit = (model?: string): RequestInit => ({
  method: "POST",
  body: JSON.stringify({
    state: { typed_so_far: "git st", recent_commands: "C00| git status" },
    questions: {
      completion: {
        type: "choice",
        instructions: "Which command are they typing?",
        criteria: { C00: "git status", C01: "git stash" },
      },
      has_completion: {
        type: "noul",
        instructions: "Does anything match?",
        criteria: { true: "some match", false: "no match" },
      },
    },
    ...(model ? { model } : {}),
  }),
});

const groqCompletion = (json: unknown, overrides: Record<string, unknown> = {}) => ({
  model: DEFAULT_GROQ_MODEL,
  choices: [{ message: { role: "assistant", content: JSON.stringify(json) } }],
  usage: { prompt_tokens: 130, completion_tokens: 12, total_tokens: 142 },
  ...overrides,
});

test("groqFetch posts a JSON mode chat completions request with the schema built from the questions", async () => {
  const fetchImpl = groqFetch({ apiKey: "gsk-test" });

  const { calls } = await withStubbedFetch(
    () =>
      new Response(
        JSON.stringify(groqCompletion({ answers: { completion: { C00: 1 }, has_completion: 0.9 } })),
        { status: 200 },
      ),
    () => fetchImpl("https://ignored.example/v1/systemone", typeSafeRequestInit()),
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal((calls[0]!.init.headers as Record<string, string>)["authorization"], "Bearer gsk-test");

  const sentBody = JSON.parse(String(calls[0]!.init.body));
  assert.equal(sentBody.model, DEFAULT_GROQ_MODEL);
  assert.equal(sentBody.response_format.type, "json_object");
  assert.equal(sentBody.reasoning_effort, "low");
  const schema = JSON.parse(sentBody.messages[0].content.split("JSON Schema:\n")[1]);
  assert.deepEqual(Object.keys(schema.properties.answers.properties), ["completion", "has_completion"]);
  assert.deepEqual(Object.keys(schema.properties.answers.properties.completion.properties), ["C00", "C01"]);
  assert.equal(schema.properties.answers.properties.has_completion.type, "number");
  assert.match(sentBody.messages[1].content, /"typed_so_far":"git st"/);
  assert.equal(sentBody.messages[0].role, "system");

  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.answers.additionalProperties, false);
  assert.equal(schema.properties.answers.properties.completion.additionalProperties, false);
});

test("groqFetch passes a per-request model override through", async () => {
  const fetchImpl = groqFetch({ apiKey: "gsk-test" });

  const { calls } = await withStubbedFetch(
    () =>
      new Response(JSON.stringify(groqCompletion({ answers: { completion: { C00: 1 }, has_completion: 1 } })), {
        status: 200,
      }),
    () => fetchImpl("https://ignored.example/v1/systemone", typeSafeRequestInit("openai/gpt-oss-120b")),
  );

  const sentBody = JSON.parse(String(calls[0]!.init.body));
  assert.equal(sentBody.model, "openai/gpt-oss-120b");
});

test("groqFetch converts the model's answer into TypeSafe's { model, answers, usage } shape", async () => {
  const fetchImpl = groqFetch({ apiKey: "gsk-test" });

  const { result: response } = await withStubbedFetch(
    () =>
      new Response(
        JSON.stringify(groqCompletion({ answers: { completion: { C00: 0.3, C01: 0.7 }, has_completion: 0.85 } })),
        { status: 200 },
      ),
    () => fetchImpl("https://ignored.example/v1/systemone", typeSafeRequestInit()),
  );

  const body = (await response.json()) as any;
  assert.equal(body.model, DEFAULT_GROQ_MODEL);
  assert.equal(body.answers.has_completion.type, "noul");
  assert.equal(body.answers.has_completion.noul, 0.85);
  assert.equal(body.answers.completion.type, "choice");
  assert.equal(body.answers.completion.choice, "C01");
  assert.equal(body.answers.completion.confidence, 0.7);
  assert.deepEqual(body.usage, { input_tokens: 130, output_tokens: 12 });
});

test("groqFetch normalizes probabilities that don't sum to 1", async () => {
  const fetchImpl = groqFetch({ apiKey: "gsk-test" });

  const { result: response } = await withStubbedFetch(
    () =>
      new Response(JSON.stringify(groqCompletion({ answers: { completion: { C00: 0.2 }, has_completion: 0.5 } })), {
        status: 200,
      }),
    () => fetchImpl("https://ignored.example/v1/systemone", typeSafeRequestInit()),
  );

  const body = (await response.json()) as any;
  // A single candidate at any positive weight normalizes to 1.
  assert.equal(body.answers.completion.probabilities.C00, 1);
});

test("groqFetch surfaces a non-2xx Groq response as TypeSafe's error shape", async () => {
  const fetchImpl = groqFetch({ apiKey: "gsk-bad" });

  const { result: response } = await withStubbedFetch(
    () =>
      new Response(
        JSON.stringify({ error: { message: "Invalid API Key", type: "invalid_request_error" } }),
        { status: 401 },
      ),
    () => fetchImpl("https://ignored.example/v1/systemone", typeSafeRequestInit()),
  );

  assert.equal(response.status, 401);
  const body = (await response.json()) as any;
  assert.equal(body.error.message, "Invalid API Key");
});

const groqReply = (content: string) =>
  new Response(
    JSON.stringify({
      model: DEFAULT_GROQ_MODEL,
      choices: [{ message: { role: "assistant", content } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200 },
  );

test("groqFetch retries once with the validation error when the answer doesn't fit", async () => {
  const fetchImpl = groqFetch({ apiKey: "gsk-test" });
  const replies = [
    groqReply(JSON.stringify({ answers: { completion: { C00: 1 } }, has_completion: "high" })),
    groqReply(JSON.stringify({ answers: { completion: { C00: 1 }, has_completion: 0.9 } })),
  ];

  const { result: response, calls } = await withStubbedFetch(
    () => replies.shift()!,
    () => fetchImpl("https://ignored.example/v1/systemone", typeSafeRequestInit()),
  );

  assert.equal(calls.length, 2);
  const retryMessages = JSON.parse(String(calls[1]!.init.body)).messages;
  assert.match(retryMessages.at(-1).content, /answers\.has_completion must be a number/);
  assert.equal(response.status, 200);
  const body = (await response.json()) as any;
  assert.equal(body.answers.has_completion.noul, 0.9);
  assert.deepEqual(body.usage, { input_tokens: 2, output_tokens: 2 });
});

test("groqFetch gives up with a non-retryable 422 when the retry is still invalid", async () => {
  const fetchImpl = groqFetch({ apiKey: "gsk-test" });

  const { result: response, calls } = await withStubbedFetch(
    () => groqReply("not json"),
    () => fetchImpl("https://ignored.example/v1/systemone", typeSafeRequestInit()),
  );

  assert.equal(calls.length, 2);
  assert.equal(response.status, 422);
  const body = (await response.json()) as any;
  assert.match(body.error.message, /not valid JSON/);
});

test("groqFetch accepts an answer the model put beside answers instead of inside it", async () => {
  const fetchImpl = groqFetch({ apiKey: "gsk-test" });

  const { result: response, calls } = await withStubbedFetch(
    () => groqReply(JSON.stringify({ answers: { completion: { C00: 1 } }, has_completion: 0.8 })),
    () => fetchImpl("https://ignored.example/v1/systemone", typeSafeRequestInit()),
  );

  assert.equal(calls.length, 1);
  const body = (await response.json()) as any;
  assert.equal(body.answers.has_completion.noul, 0.8);
});

test("groqFetch skips the retry when a second call wouldn't fit in the timeout", async () => {
  const fetchImpl = groqFetch({ apiKey: "gsk-test", timeoutMs: 0 });

  const { result: response, calls } = await withStubbedFetch(
    () => groqReply("not json"),
    () => fetchImpl("https://ignored.example/v1/systemone", typeSafeRequestInit()),
  );

  assert.equal(calls.length, 1);
  assert.equal(response.status, 422);
});

"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { fakeSuggest } from "@/lib/fake-rank";
import { FAKE_HISTORY } from "@/lib/fake-history";
import type { Suggestion } from "@/lib/suggest-core";

const PROMPT = "➜";
const MIN_CHARS = 2; // mirrors GUESSWORK_MIN_CHARS's default
const DEBOUNCE_MS = 150; // roughly the real plugin's ~110ms zle debounce

// Picked to exercise both modes against FAKE_HISTORY: "gst" and "kub" only
// resolve via fuzzy/abbreviation matching, "docker" and "git log" are literal
// prefixes with more than one candidate. Matches the hint text below.
const PRESETS = ["gst", "docker", "kub", "git log"];

interface RanLine {
  command: string;
}

interface SuggestResponse {
  ok: boolean;
  suggestion?: Suggestion | null;
  reason?: string;
  source?: "model";
  rankedBy?: string;
}

/** What the caption says about the ranker: live with a name, demo mode, or unknown (undefined). */
interface LiveStatus {
  live: boolean;
  /** Who ranked it, e.g. "the real Jev model" or "openai/gpt-oss-120b on Groq". Only set when live. */
  rankedBy?: string;
}

interface FetchedSuggestion {
  /** The server's answer, including a deliberate "nothing fits". Only `undefined` falls back to `fakeSuggest()`. */
  suggestion: Suggestion | null | undefined;
  /** live: a model ranked this. not live: the server can't reach one. undefined: no signal either way. */
  status: LiveStatus | undefined;
}

function rankedByOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Asks the real /api/suggest route (a rate-limited server proxy to a real
 * model, see src/lib/model-client.ts) for a ranked suggestion.
 * `suggestion` is undefined on ANY non-success outcome -- rate limit, no
 * server credentials, provider timeout, or a network failure reaching the
 * route at all -- so the caller has one fallback path, not several.
 * `status` lets the caption follow what actually happened: a key that
 * is set but dead looks live to `GET /api/suggest` but fails here.
 */
async function fetchModelSuggestion(
  typed: string,
  signal: AbortSignal,
): Promise<FetchedSuggestion> {
  try {
    const res = await fetch("/api/suggest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ typed }),
      signal,
    });
    const data = (await res.json()) as SuggestResponse;
    const status: LiveStatus | undefined =
      data.source === "model"
        ? { live: true, rankedBy: rankedByOf(data.rankedBy) }
        : data.reason === "unconfigured" ||
            data.reason === "provider_error" ||
            data.reason === "rate_limited"
          ? // These all mean the caller shows `fakeSuggest()` output, so the
            // caption must not keep saying a model ranked it.
            { live: false }
          : undefined;
    return {
      suggestion: data.ok ? (data.suggestion ?? null) : undefined,
      status,
    };
  } catch {
    return { suggestion: undefined, status: undefined };
  }
}

/**
 * Whether this deploy can reach a real model, and which. Both keys are
 * optional (see src/env.ts), and without them every fuzzy suggestion comes
 * from `fakeSuggest()`, so the caption has to say so instead of claiming a
 * live model. A failed request returns undefined (unknown), not demo mode,
 * so a flaky status call never labels a working deploy as demo mode.
 */
async function fetchLiveStatus(
  signal: AbortSignal,
): Promise<LiveStatus | undefined> {
  try {
    const res = await fetch("/api/suggest", { signal });
    const data = (await res.json()) as { live?: unknown; rankedBy?: unknown };
    if (typeof data.live !== "boolean") return undefined;
    return data.live
      ? { live: true, rankedBy: rankedByOf(data.rankedBy) }
      : { live: false };
  } catch {
    return undefined;
  }
}

/**
 * A hand-built terminal look-alike, not xterm.js and not a real shell.
 *
 * This exists because a real zsh (and therefore real `zle`/`POSTDISPLAY`,
 * the mechanism `zsh/guesswork.plugin.zsh` hooks) cannot run in a browser --
 * WebContainers only sandbox Node, not native binaries -- and off-the-shelf
 * React terminal packages don't support inline ghost-text autosuggestion,
 * which is the entire point of this demo. So: a plain styled div, a hidden
 * input capturing real keystrokes, and a real ranked suggestion fetched from
 * `/api/suggest` (falling back to `fakeSuggest()`, see `../lib/fake-rank.ts`,
 * only when the real call is unavailable). The mode selection (prefix vs.
 * fuzzy) and the `⇢` / plain-completion display format are the real plugin's
 * logic, ported as-is in `suggest-core.ts`.
 */
interface SuggestionResult {
  /** The buffer this suggestion was computed for -- see `effectiveSuggestion`. */
  buffer: string;
  suggestion: Suggestion | undefined;
}

export function TerminalPlayground() {
  const [buffer, setBuffer] = useState("");
  const [ranLines, setRanLines] = useState<RanLine[]>([]);
  const [result, setResult] = useState<SuggestionResult | undefined>();
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [live, setLive] = useState<LiveStatus | undefined>();

  useEffect(() => {
    const controller = new AbortController();
    fetchLiveStatus(controller.signal).then((status) => {
      // A suggestion result that already landed is the stronger signal.
      if (!controller.signal.aborted) setLive((current) => current ?? status);
    });
    return () => controller.abort();
  }, []);

  // Below MIN_CHARS, `effectiveSuggestion` below hides whatever's in
  // `result` at render time -- no setState here, so a short buffer never
  // needs to synchronously clear state the way an early-return would.
  useEffect(() => {
    if (buffer.trim().length < MIN_CHARS) return;

    const timer = setTimeout(() => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      fetchModelSuggestion(buffer, controller.signal).then(
        ({ suggestion: real, status }) => {
          if (controller.signal.aborted) return;
          if (status !== undefined) setLive(status);
          if (real !== undefined) {
            setResult({ buffer, suggestion: real ?? undefined });
            return;
          }
          const fake = fakeSuggest(buffer, FAKE_HISTORY);
          setResult({
            buffer,
            suggestion: fake && {
              command: fake.command,
              score: fake.score,
              isPrefix: fake.kind === "prefix",
            },
          });
        },
      );
    }, DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [buffer]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // Requires the result to have been computed for the CURRENT buffer, not
  // just any recent one -- otherwise a suggestion fetched while the visitor
  // was still typing an earlier prefix could get displayed (and accepted)
  // against a buffer it was never ranked for, once the debounce window
  // closes on a buffer that still happens to clear MIN_CHARS.
  const effectiveSuggestion =
    buffer.trim().length >= MIN_CHARS && result?.buffer === buffer
      ? result.suggestion
      : undefined;

  function acceptSuggestion() {
    if (!effectiveSuggestion) return;
    setBuffer(effectiveSuggestion.command);
    // Move the real cursor to the end so a second accept keystroke doesn't
    // land mid-word, matching the real plugin only accepting at end-of-line.
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) el.setSelectionRange(el.value.length, el.value.length);
    });
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    const atEnd =
      e.currentTarget.selectionStart === buffer.length &&
      e.currentTarget.selectionEnd === buffer.length;

    if (e.key === "Tab") {
      // Tab always accepts, same as the real plugin's dedicated widget.
      if (effectiveSuggestion) {
        e.preventDefault();
        acceptSuggestion();
      }
      return;
    }

    if (e.key === "ArrowRight" && atEnd && effectiveSuggestion) {
      // Real plugin: forward-char / end-of-line accept only at end-of-line.
      e.preventDefault();
      acceptSuggestion();
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      const command = buffer.trim();
      if (command.length > 0) {
        setRanLines((lines) => [...lines.slice(-4), { command }]);
      }
      setBuffer("");
    }
  }

  const ghost = useMemo(() => {
    if (!effectiveSuggestion) return null;
    const scoreLabel = ` [${effectiveSuggestion.score.toFixed(2)}]`;
    if (effectiveSuggestion.isPrefix) {
      return {
        text: effectiveSuggestion.command.slice(buffer.length) + scoreLabel,
      };
    }
    return { text: `  ⇢ ${effectiveSuggestion.command}${scoreLabel}` };
  }, [effectiveSuggestion, buffer]);

  // Named to avoid the "use..." hook-naming convention -- it's a plain
  // event handler, not a hook, but react-hooks/rules-of-hooks can't tell.
  function applyPreset(preset: string) {
    setBuffer(preset);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  return (
    <div className="w-full max-w-2xl">
      <div className="mb-3 flex flex-wrap items-center justify-center gap-2 font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
        <span className="mr-1">Try:</span>
        {PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            onClick={() => applyPreset(preset)}
            className="border border-border bg-card px-2.5 py-1 text-foreground/70 transition hover:border-primary hover:text-primary"
          >
            {preset}
          </button>
        ))}
      </div>
      <div
        className="border border-terminal-border bg-terminal-bg shadow-2xl shadow-black/40"
        onClick={() => inputRef.current?.focus()}
      >
        <div className="flex items-center gap-1.5 border-b border-terminal-border bg-terminal-header px-4 py-3">
          <span className="h-2 w-2 rounded-full bg-terminal-dot" />
          <span className="h-2 w-2 rounded-full bg-terminal-dot" />
          <span className="h-2 w-2 rounded-full bg-terminal-dot" />
          <span className="ml-3 text-xs text-terminal-muted">
            zsh &mdash; guesswork playground
          </span>
        </div>

        <div className="cursor-text px-4 py-4 font-mono text-[13px] leading-6 sm:text-sm">
          {ranLines.map((line, i) => (
            <div key={i} className="text-terminal-muted">
              <span className="text-primary">{PROMPT}</span> {line.command}
            </div>
          ))}

          <div className="relative flex items-start">
            <span className="mr-2 select-none text-primary">{PROMPT}</span>
            <span className="whitespace-pre-wrap break-all text-terminal-text">
              {buffer}
              <span className="inline-block w-[1ch] animate-[gw-blink_1s_steps(1)_infinite] bg-terminal-text align-middle">
                &nbsp;
              </span>
              {ghost && (
                <span className="text-terminal-muted">{ghost.text}</span>
              )}
            </span>
          </div>

          <input
            ref={inputRef}
            value={buffer}
            onChange={(e) => setBuffer(e.target.value)}
            onKeyDown={handleKeyDown}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            aria-label="Try guesswork: type a command"
            className="sr-only"
          />
        </div>

        <div className="border-t border-terminal-border px-4 py-2 text-[11px] text-terminal-muted">
          Try <code className="text-terminal-text">git</code>,{" "}
          <code className="text-terminal-text">docker</code>, or{" "}
          <code className="text-terminal-text">kub</code> &middot;{" "}
          <kbd className="text-terminal-text">Tab</kbd> or{" "}
          <kbd className="text-terminal-text">&rarr;</kbd> to accept
        </div>
      </div>
      <p className="mx-auto mt-2.5 min-h-12 max-w-xl text-center font-mono text-xs leading-4 text-muted-foreground sm:min-h-8">
        {live?.live === true && (
          <>
            A live demo, ranked by {live.rankedBy ?? "a real model"} &mdash;
            not a recording, not hardcoded.
          </>
        )}
        {live?.live === false && (
          <>
            Demo mode: suggestions and scores here come from a simple local
            scorer. The installed plugin uses a real model.
          </>
        )}
      </p>
    </div>
  );
}

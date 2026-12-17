/**
 * In-memory fixed-window rate limiter, matching the pattern used across
 * other findmalek projects (e.g. sonaraem's `packages/orpc/src/utils/rate-limiter.ts`).
 *
 * Tradeoff, same as there: a single-process Map. Fine for this site's
 * traffic (one small self-hosted container), but limits are NOT shared across
 * serverless function instances -- swap for Upstash Redis (or similar)
 * before this needs to hold under multi-instance concurrent load. Adding
 * that now would be solving a scaling problem this site doesn't have yet.
 */

interface RateLimitConfig {
  max: number;
  windowMs: number;
  keyPrefix?: string;
}

interface RateLimitResult {
  success: boolean;
  remaining: number;
  reset: number;
  retryAfter?: number;
}

class MemoryStore {
  private store = new Map<string, { count: number; resetTime: number }>();

  get(key: string) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.resetTime) {
      this.store.delete(key);
      return null;
    }
    return entry;
  }

  set(key: string, value: { count: number; resetTime: number }) {
    this.store.set(key, value);
  }

  cleanup() {
    const now = Date.now();
    for (const [key, entry] of this.store.entries()) {
      if (now > entry.resetTime) this.store.delete(key);
    }
  }
}

const memoryStore = new MemoryStore();

if (typeof setInterval !== "undefined") {
  setInterval(() => memoryStore.cleanup(), 60 * 1000);
}

export class RateLimiter {
  private config: Required<RateLimitConfig>;

  constructor(config: RateLimitConfig) {
    this.config = { keyPrefix: "ratelimit", ...config };
  }

  check(identifier: string): RateLimitResult {
    const key = `${this.config.keyPrefix}:${identifier}`;
    const now = Date.now();
    const entry = memoryStore.get(key);

    if (!entry || now > entry.resetTime) {
      const resetTime = now + this.config.windowMs;
      memoryStore.set(key, { count: 1, resetTime });
      return { success: true, remaining: this.config.max - 1, reset: resetTime };
    }

    const count = entry.count + 1;
    memoryStore.set(key, { count, resetTime: entry.resetTime });

    if (count > this.config.max) {
      return {
        success: false,
        remaining: 0,
        reset: entry.resetTime,
        retryAfter: Math.ceil((entry.resetTime - now) / 1000),
      };
    }

    return { success: true, remaining: this.config.max - count, reset: entry.resetTime };
  }

  /**
   * The site sits behind Dokploy's Traefik, which drops forwarding headers
   * from untrusted clients and sets `X-Real-Ip` / `X-Forwarded-For` itself.
   * Prefer `X-Real-Ip`, then the right-most `X-Forwarded-For` entry (the one
   * the nearest proxy appended). Never `x-vercel-forwarded-for`: off Vercel
   * nothing strips it, so any client could pick a fresh bucket per request.
   */
  getIdentifier(headers: Headers): string {
    const realIp = headers.get("x-real-ip")?.trim();
    const forwardedFor = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();

    const ip = realIp || forwardedFor;

    return ip ? `ip:${ip}` : "anonymous";
  }
}

/**
 * Three layers. `perIp` runs on every request and stops any one visitor
 * from hammering the endpoint (generous enough for real typing -- a few
 * requests per keystroke burst). The two provider budgets only count
 * requests that actually reach a model (after the answer cache in the route
 * misses), and are the hard backstop against a distributed hit or scraper
 * running up the bill regardless of how requests are spread across IPs:
 * `providerPerMinute` keeps bursts far under the Groq key's tokens-per-minute
 * limit (the key is shared with other apps; one call is roughly 1.5K input
 * tokens plus reasoning output), `providerPerDay` caps the total.
 */
export const suggestRateLimiters = {
  perIp: new RateLimiter({ max: 30, windowMs: 60 * 1000, keyPrefix: "suggest:ip" }),
  providerPerMinute: new RateLimiter({ max: 20, windowMs: 60 * 1000, keyPrefix: "suggest:provider:minute" }),
  providerPerDay: new RateLimiter({ max: 3000, windowMs: 24 * 60 * 60 * 1000, keyPrefix: "suggest:provider:day" }),
};

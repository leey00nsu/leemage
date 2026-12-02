import { type NextRequest, NextResponse } from "next/server";
import type { AuthenticatedRequest } from "./session-auth";
import { getRateLimitPolicyIdForPath } from "@/shared/config/rate-limit";
import { RATE_LIMIT_CONFIG, rateLimitSettings } from "@/lib/config/rate-limit";
import { getClientIp } from "@/lib/http/client-ip";

// ============================================
// Rate Limit Store Interface & Implementations
// ============================================

/**
 * Rate limit entry stored in the store
 */
export interface RateLimitEntry {
  /** Timestamps of requests in current window */
  requests: number[];
  /** If blocked, when the block expires */
  blockedUntil?: number;
}

/**
 * Interface for rate limit storage backends.
 * Implement this interface to use Redis or other storage.
 */
export interface RateLimitStore {
  /** Get entry for a key, returns null if not found */
  get(key: string): RateLimitEntry | null;
  /** Set entry for a key */
  set(key: string, entry: RateLimitEntry): void;
  /** Delete entry for a key */
  delete(key: string): void;
  /** Optional cleanup method for removing stale entries */
  cleanup?(windowMs: number): void;
  /** Get current entry count (for testing/monitoring) */
  size(): number;
}

/**
 * In-memory implementation of RateLimitStore.
 * Suitable for single-server deployments.
 */
export class MemoryStore implements RateLimitStore {
  private entries: Map<string, RateLimitEntry> = new Map();

  get(key: string): RateLimitEntry | null {
    return this.entries.get(key) ?? null;
  }

  set(key: string, entry: RateLimitEntry): void {
    this.entries.set(key, entry);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  cleanup(windowMs: number): void {
    const now = Date.now();
    const windowStart = now - windowMs;

    for (const [key, entry] of this.entries) {
      const hasRecentRequests = entry.requests.some((t) => t > windowStart);
      const isBlocked = entry.blockedUntil && entry.blockedUntil > now;

      if (!hasRecentRequests && !isBlocked) {
        this.entries.delete(key);
      }
    }
  }

  size(): number {
    return this.entries.size;
  }
}

// ============================================
// Rate Limiter Configuration & Types
// ============================================

/**
 * Rate limit configuration
 */
export interface RateLimitConfig {
  /** Time window in milliseconds */
  windowMs: number;
  /** Maximum requests allowed per window */
  maxRequests: number;
  /** Block duration in milliseconds when limit exceeded */
  blockDurationMs: number;
  /** Custom key generator function */
  keyGenerator?: (req: NextRequest) => string;
  /** Custom storage backend (defaults to MemoryStore) */
  store?: RateLimitStore;
}

/**
 * Result of a rate limit check
 */
export interface RateLimitResult {
  /** Whether the request is allowed */
  allowed: boolean;
  /** Remaining requests in current window */
  remaining: number;
  /** When the rate limit resets */
  resetAt: Date;
  /** Seconds until retry is allowed (only when blocked) */
  retryAfter?: number;
}

// ============================================
// Rate Limiter Class
// ============================================

/**
 * Rate limiter using sliding window algorithm.
 * Supports pluggable storage backends via RateLimitStore interface.
 */
export class RateLimiter {
  private store: RateLimitStore;
  private config: Omit<Required<RateLimitConfig>, "store">;

  constructor(config: RateLimitConfig) {
    this.store = config.store ?? new MemoryStore();
    this.config = {
      windowMs: config.windowMs,
      maxRequests: config.maxRequests,
      blockDurationMs: config.blockDurationMs,
      keyGenerator: config.keyGenerator ?? this.defaultKeyGenerator,
    };

    if (typeof setInterval !== "undefined" && this.store.cleanup) {
      setInterval(
        () => this.store.cleanup?.(this.config.windowMs),
        rateLimitSettings.cleanupIntervalMs,
      );
    }
  }

  /**
   * Default key generator using IP address
   */
  private defaultKeyGenerator(req: NextRequest): string {
    return getClientIp(req);
  }

  /**
   * Check if a request is allowed under the rate limit
   */
  check(key: string): RateLimitResult {
    const now = Date.now();
    const windowStart = now - this.config.windowMs;

    let entry = this.store.get(key);

    // Initialize entry if not exists
    if (!entry) {
      entry = { requests: [] };
    }

    // Check if currently blocked
    if (entry.blockedUntil && entry.blockedUntil > now) {
      const retryAfter = Math.ceil((entry.blockedUntil - now) / 1000);
      return {
        allowed: false,
        remaining: 0,
        resetAt: new Date(entry.blockedUntil),
        retryAfter,
      };
    }

    // Clear block if expired
    if (entry.blockedUntil && entry.blockedUntil <= now) {
      entry.blockedUntil = undefined;
      entry.requests = [];
    }

    // Filter requests within the current window (sliding window)
    entry.requests = entry.requests.filter((timestamp) => timestamp > windowStart);

    // Check if limit exceeded
    if (entry.requests.length >= this.config.maxRequests) {
      entry.blockedUntil = now + this.config.blockDurationMs;
      this.store.set(key, entry);
      const retryAfter = Math.ceil(this.config.blockDurationMs / 1000);
      
      return {
        allowed: false,
        remaining: 0,
        resetAt: new Date(entry.blockedUntil),
        retryAfter,
      };
    }

    // Add current request
    entry.requests.push(now);
    this.store.set(key, entry);

    const oldestRequest = entry.requests[0];
    const resetAt = new Date(oldestRequest + this.config.windowMs);

    return {
      allowed: true,
      remaining: this.config.maxRequests - entry.requests.length,
      resetAt,
    };
  }

  /**
   * Reset rate limit for a specific key
   */
  reset(key: string): void {
    this.store.delete(key);
  }

  /**
   * Get the key for a request
   */
  getKey(req: NextRequest): string {
    return this.config.keyGenerator(req);
  }

  /**
   * Get current entry count (for testing/monitoring)
   */
  getEntryCount(): number {
    return this.store.size();
  }
}

// ============================================
// Response Helpers
// ============================================

/**
 * Creates a 429 Too Many Requests response
 */
export function createRateLimitResponse(result: RateLimitResult): NextResponse {
  const response = NextResponse.json(
    {
      code: "RATE_LIMIT_EXCEEDED",
      message: "Rate limit exceeded. Please try again later.",
    },
    { status: 429 },
  );

  if (result.retryAfter) {
    response.headers.set("Retry-After", result.retryAfter.toString());
  }
  response.headers.set("X-RateLimit-Remaining", result.remaining.toString());
  response.headers.set("X-RateLimit-Reset", result.resetAt.toISOString());

  return response;
}

export function applyRateLimitHeaders(
  response: NextResponse,
  result: RateLimitResult,
) {
  response.headers.set("X-RateLimit-Remaining", result.remaining.toString());
  response.headers.set("X-RateLimit-Reset", result.resetAt.toISOString());
  return response;
}

// ============================================
// Higher-Order Functions
// ============================================

/**
 * HOF that wraps handlers with rate limiting.
 */
export function withRateLimit<T extends Record<string, string | string[]>>(
  handler: (
    req: NextRequest,
    context: { params: Promise<T> }
  ) => Promise<NextResponse> | NextResponse,
  limiter: RateLimiter
) {
  return async (
    req: NextRequest,
    context: { params: Promise<T> }
  ): Promise<NextResponse> => {
    const key = limiter.getKey(req);
    const result = limiter.check(key);

    if (!result.allowed) {
      return createRateLimitResponse(result);
    }

    const response = await handler(req, context);
    return applyRateLimitHeaders(response, result);
  };
}

/**
 * Combines rate limiting with session authentication.
 */
export function withRateLimitAndAuth<T extends Record<string, string | string[]>>(
  handler: (
    req: AuthenticatedRequest,
    context: { params: Promise<T> }
  ) => Promise<NextResponse> | NextResponse,
  limiter: RateLimiter
) {
  return async (
    req: NextRequest,
    context: { params: Promise<T> }
  ): Promise<NextResponse> => {
    const key = limiter.getKey(req);
    const result = limiter.check(key);

    if (!result.allowed) {
      return createRateLimitResponse(result);
    }

    // Validate session first
    const { validateSession } = await import("./session-auth");
    const session = await validateSession();
    
    if (!session) {
      return NextResponse.json(
        { code: "AUTH_NO_SESSION", message: "Authentication is required." },
        { status: 401 }
      );
    }

    // Attach session to request
    const authenticatedReq = req as AuthenticatedRequest;
    authenticatedReq.session = session;
    
    const response = await handler(authenticatedReq, context);
    return applyRateLimitHeaders(response, result);
  };
}

// ============================================
// Pre-configured Rate Limiters
// ============================================

export const loginRateLimiter = new RateLimiter({
  ...RATE_LIMIT_CONFIG.login,
});

export const apiRateLimiter = new RateLimiter({
  ...RATE_LIMIT_CONFIG.api,
});

export const uploadRateLimiter = new RateLimiter({
  ...RATE_LIMIT_CONFIG.uploadConfirm,
});

export const rateLimiters = {
  login: loginRateLimiter,
  api: apiRateLimiter,
  uploadConfirm: uploadRateLimiter,
  bulkUpload: new RateLimiter(RATE_LIMIT_CONFIG.bulkUpload),
  uploadPut: new RateLimiter(RATE_LIMIT_CONFIG.uploadPut),
};

export function checkIdentityRateLimit(
  request: NextRequest,
  identity: string,
) {
  const pathname = request.nextUrl.pathname;
  const policy = getRateLimitPolicyIdForPath(pathname);
  const isUpload = policy === "uploadConfirm" || policy === "bulkUpload";
  const projectId = pathname.match(/\/projects\/([^/]+)/)?.[1] ?? "none";
  const limiter = isUpload ? rateLimiters[policy] : apiRateLimiter;
  const scope = isUpload ? `project:${projectId}` : "api";
  return limiter.check(`identity:${identity}:${scope}`);
}

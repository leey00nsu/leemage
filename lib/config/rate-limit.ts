import type { RateLimitPolicies, RateLimitPolicy } from "@/shared/config/rate-limit";

const MAX_TIMER_SECONDS = Math.floor(2_147_483_647 / 1000);
const SECOND = 1000;

export function readRateLimitSettings(env: Record<string, string | undefined> = process.env) {
  function positiveInteger(name: string, fallback: number, max = Number.MAX_SAFE_INTEGER) {
    const raw = env[name]?.trim();
    if (!raw || !/^\d+$/.test(raw)) return fallback;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 1 && value <= max ? value : fallback;
  }

  function seconds(name: string, fallback: number) {
    return positiveInteger(name, fallback, MAX_TIMER_SECONDS);
  }

  function policy(name: string, maxRequests: number, blockSeconds: number): RateLimitPolicy {
    const prefix = `RATE_LIMIT_${name}`;
    return {
      maxRequests: positiveInteger(`${prefix}_MAX_REQUESTS`, maxRequests),
      windowMs: seconds(`${prefix}_WINDOW_SECONDS`, 60) * SECOND,
      blockDurationMs: seconds(`${prefix}_BLOCK_SECONDS`, blockSeconds) * SECOND,
    };
  }

  const policies: RateLimitPolicies = {
    login: policy("LOGIN", 5, 900),
    api: policy("API", 100, 60),
    uploadConfirm: policy("UPLOAD_CONFIRM", 20, 300),
    bulkUpload: policy("BULK_UPLOAD", 10, 60),
    uploadPut: policy("OCI_PUT", 500, 60),
  };

  return {
    policies,
    cleanupIntervalMs: seconds("RATE_LIMIT_CLEANUP_INTERVAL_SECONDS", 60) * SECOND,
    bulkMaxItems: positiveInteger("BULK_UPLOAD_MAX_ITEMS", 500),
    bulkConfirmConcurrency: positiveInteger("BULK_CONFIRM_CONCURRENCY", 4),
    ociPutMaxConcurrent: positiveInteger("OCI_PUT_MAX_CONCURRENT", 20),
    ociPutBusyRetryAfterSeconds: seconds("OCI_PUT_BUSY_RETRY_AFTER_SECONDS", 1),
  };
}

export const rateLimitSettings = readRateLimitSettings();
export const RATE_LIMIT_CONFIG = rateLimitSettings.policies;

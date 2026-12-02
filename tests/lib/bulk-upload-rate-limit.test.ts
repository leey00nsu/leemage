import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { checkIdentityRateLimit, rateLimiters } from "@/lib/auth/rate-limiter";
import { getRateLimitPolicyIdForPath } from "@/shared/config/rate-limit";
import { RATE_LIMIT_CONFIG, readRateLimitSettings } from "@/lib/config/rate-limit";

vi.mock("next-intl/middleware", () => ({ default: () => vi.fn() }));

function request(path: string, method = "POST") {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "x-real-ip": "192.0.2.84" },
  });
}

it("isolates single-file, bulk, and OCI PUT limits at the proxy", async () => {
  const files = "/api/v1/projects/bulk-rate/files";
  const presign = request(`${files}/bulk-presign`);
  const confirm = request(`${files}/bulk-confirm`);
  const put = request("/api/uploads/file", "PUT");
  const single = request(`${files}/confirm`);
  const ipKey = `ip:${rateLimiters.bulkUpload.getKey(presign)}`;

  try {
    expect((await proxy(presign)).status).toBe(200);
    for (let i = 0; i < RATE_LIMIT_CONFIG.uploadPut.maxRequests; i++) {
      expect((await proxy(put)).status).toBe(200);
    }
    const rejectedPut = await proxy(put);
    expect(rejectedPut.status).toBe(429);
    expect(rejectedPut.headers.get("Retry-After")).toBe(String(RATE_LIMIT_CONFIG.uploadPut.blockDurationMs / 1000));

    for (let i = 1; i < RATE_LIMIT_CONFIG.bulkUpload.maxRequests; i++) {
      expect((await proxy(confirm)).status).toBe(200);
    }
    const rejectedPresign = await proxy(presign);
    expect(rejectedPresign.status).toBe(429);
    expect(rejectedPresign.headers.get("Retry-After")).toBe(String(RATE_LIMIT_CONFIG.bulkUpload.blockDurationMs / 1000));
    expect((await proxy(single)).status).toBe(200);
  } finally {
    for (const request of [presign, put, single]) {
      rateLimiters[getRateLimitPolicyIdForPath(request.nextUrl.pathname)].reset(ipKey);
    }
  }
});

it("shares the authenticated bulk limit between stages in the same project", () => {
  const identity = "bulk-rate-test-api-key";
  const project = "/api/v1/projects/one/files";
  try {
    for (let i = 0; i < RATE_LIMIT_CONFIG.bulkUpload.maxRequests; i++) {
      expect(checkIdentityRateLimit(request(`${project}/bulk-presign`), identity).allowed).toBe(true);
    }
    expect(checkIdentityRateLimit(request(`${project}/bulk-confirm`), identity)).toMatchObject({
      allowed: false,
      retryAfter: RATE_LIMIT_CONFIG.bulkUpload.blockDurationMs / 1000,
    });
    expect(checkIdentityRateLimit(request("/api/v1/projects/two/files/bulk-confirm"), identity).allowed).toBe(true);
    expect(checkIdentityRateLimit(request(`${project}/confirm`), identity).allowed).toBe(true);
  } finally {
    rateLimiters.bulkUpload.reset(`identity:${identity}:project:one`);
    rateLimiters.bulkUpload.reset(`identity:${identity}:project:two`);
    rateLimiters.uploadConfirm.reset(`identity:${identity}:project:one`);
  }
});

it.each([
  ["LOGIN", "login"],
  ["API", "api"],
  ["UPLOAD_CONFIRM", "uploadConfirm"],
  ["BULK_UPLOAD", "bulkUpload"],
  ["OCI_PUT", "uploadPut"],
] as const)("%s reads request count, window and block duration from its environment", (prefix, policy) => {
  const env = {
    [`RATE_LIMIT_${prefix}_MAX_REQUESTS`]: "12",
    [`RATE_LIMIT_${prefix}_WINDOW_SECONDS`]: "30",
    [`RATE_LIMIT_${prefix}_BLOCK_SECONDS`]: "45",
  };
  expect(readRateLimitSettings(env).policies[policy]).toEqual({
    maxRequests: 12, windowMs: 30_000, blockDurationMs: 45_000,
  });
});

it("reads upload and maintenance settings and falls back for invalid values", () => {
  const settings = readRateLimitSettings({
    RATE_LIMIT_OCI_PUT_MAX_REQUESTS: "800.5",
    RATE_LIMIT_API_WINDOW_SECONDS: "0",
    RATE_LIMIT_LOGIN_BLOCK_SECONDS: "-1",
    RATE_LIMIT_CLEANUP_INTERVAL_SECONDS: "12",
    BULK_UPLOAD_MAX_ITEMS: "675",
    BULK_CONFIRM_CONCURRENCY: "8",
    OCI_PUT_MAX_CONCURRENT: "7",
    OCI_PUT_BUSY_RETRY_AFTER_SECONDS: "3",
  });
  expect(settings).toMatchObject({
    policies: {
      api: { windowMs: 60_000 },
      login: { blockDurationMs: 900_000 },
      uploadPut: { maxRequests: 500, windowMs: 60_000 },
    },
    cleanupIntervalMs: 12_000,
    bulkMaxItems: 675,
    bulkConfirmConcurrency: 8,
    ociPutMaxConcurrent: 7,
    ociPutBusyRetryAfterSeconds: 3,
  });
  expect(readRateLimitSettings({ BULK_UPLOAD_MAX_ITEMS: "bad" }).bulkMaxItems).toBe(500);
});

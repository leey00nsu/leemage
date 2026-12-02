export type RateLimitPolicyId = "login" | "api" | "uploadConfirm" | "bulkUpload" | "uploadPut";

export interface RateLimitPolicy {
  maxRequests: number;
  windowMs: number;
  blockDurationMs: number;
}

export type RateLimitPolicies = Record<RateLimitPolicyId, RateLimitPolicy>;

export function getRateLimitPolicyIdForPath(pathname: string): RateLimitPolicyId {
  if (pathname === "/api/auth/login") {
    return "login";
  }

  if (/^\/api\/uploads\/[^/]+$/.test(pathname)) {
    return "uploadPut";
  }

  if (/^\/api\/v1\/projects\/[^/]+\/files\/bulk-(?:presign|confirm)$/.test(pathname)) {
    return "bulkUpload";
  }

  if (/^\/api(?:\/v1)?\/projects\/[^/]+\/files\/(?:presign|confirm)$/.test(pathname)) {
    return "uploadConfirm";
  }

  return "api";
}

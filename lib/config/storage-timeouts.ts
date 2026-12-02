const MAX_TIMER_MS = 2_147_483_647;

export function readStorageTimeouts(env: Record<string, string | undefined> = process.env) {
  function positiveInteger(name: string, fallback: number, max = MAX_TIMER_MS) {
    const raw = env[name]?.trim();
    if (!raw || !/^\d+$/.test(raw)) return fallback;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 && value <= max ? value : fallback;
  }

  const ociPutMaxMs = positiveInteger("LEEMAGE_OCI_PUT_MAX_TIMEOUT_MS", 600_000);
  return {
    r2ConnectMs: positiveInteger("LEEMAGE_R2_CONNECT_TIMEOUT_MS", 5_000),
    r2RequestMs: positiveInteger("LEEMAGE_R2_REQUEST_TIMEOUT_MS", 30_000),
    r2SocketMs: positiveInteger("LEEMAGE_R2_SOCKET_TIMEOUT_MS", 30_000),
    ociRequestMs: positiveInteger("LEEMAGE_OCI_REQUEST_TIMEOUT_MS", 30_000),
    ociPutMinMs: Math.min(positiveInteger("LEEMAGE_OCI_PUT_MIN_TIMEOUT_MS", 120_000), ociPutMaxMs),
    ociPutMaxMs,
    ociPutGraceMs: positiveInteger("LEEMAGE_OCI_PUT_GRACE_MS", 30_000),
    ociPutMinBitsPerSecond: positiveInteger("LEEMAGE_OCI_PUT_MIN_BITS_PER_SECOND", 2_000_000, Number.MAX_SAFE_INTEGER),
    uploadUrlTtlSeconds: positiveInteger("LEEMAGE_UPLOAD_URL_TTL_SECONDS", 900, 604_800),
    uploadStagingGraceMs: Math.max(
      ociPutMaxMs,
      positiveInteger("LEEMAGE_UPLOAD_STAGING_GRACE_MS", 600_000),
    ),
  };
}

export const storageTimeouts = readStorageTimeouts();

export function getOciPutTimeoutMs(bytes: number): number {
  const transferMs = Math.ceil(bytes * 8_000 / storageTimeouts.ociPutMinBitsPerSecond);
  return Math.min(
    storageTimeouts.ociPutMaxMs,
    Math.max(storageTimeouts.ociPutMinMs, transferMs + storageTimeouts.ociPutGraceMs),
  );
}

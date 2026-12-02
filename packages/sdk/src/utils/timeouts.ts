import { NetworkError } from "../errors";

export interface LeemageTimeouts {
  apiMs: number;
  bulkConfirmSmallMs: number;
  bulkConfirmMediumMs: number;
  bulkConfirmLargeMs: number;
  putMinMs: number;
  putMaxMs: number;
  putGraceMs: number;
  putMinBitsPerSecond: number;
  putIdleMs: number;
}

const MAX_TIMER_MS = 2_147_483_647;

function validTimeout(value: number) {
  return Number.isFinite(value) && value > 0 && value <= MAX_TIMER_MS;
}

export function validateTimeout(value: number): number {
  if (!validTimeout(value)) {
    throw new Error("timeout은 0보다 크고 2147483647 이하인 밀리초 값이어야 합니다.");
  }
  return value;
}

export function resolveTimeouts(overrides: Partial<LeemageTimeouts> = {}): LeemageTimeouts {
  const env = typeof process === "undefined" ? undefined : process.env;
  function envNumber(name: string, fallback: number, max = MAX_TIMER_MS) {
    const raw = env?.[name]?.trim();
    if (!raw || !/^\d+$/.test(raw)) return fallback;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 && value <= max ? value : fallback;
  }

  const defaults: LeemageTimeouts = {
    apiMs: envNumber("LEEMAGE_SDK_API_TIMEOUT_MS", 30_000),
    bulkConfirmSmallMs: envNumber("LEEMAGE_SDK_BULK_CONFIRM_SMALL_TIMEOUT_MS", 45_000),
    bulkConfirmMediumMs: envNumber("LEEMAGE_SDK_BULK_CONFIRM_MEDIUM_TIMEOUT_MS", 90_000),
    bulkConfirmLargeMs: envNumber("LEEMAGE_SDK_BULK_CONFIRM_LARGE_TIMEOUT_MS", 180_000),
    putMinMs: envNumber("LEEMAGE_SDK_PUT_MIN_TIMEOUT_MS", 120_000),
    putMaxMs: envNumber("LEEMAGE_SDK_PUT_MAX_TIMEOUT_MS", 600_000),
    putGraceMs: envNumber("LEEMAGE_SDK_PUT_GRACE_MS", 30_000),
    putMinBitsPerSecond: envNumber("LEEMAGE_SDK_PUT_MIN_BITS_PER_SECOND", 2_000_000, Number.MAX_SAFE_INTEGER),
    putIdleMs: envNumber("LEEMAGE_SDK_PUT_IDLE_TIMEOUT_MS", 60_000),
  };
  const settings = { ...defaults };
  for (const name of Object.keys(defaults) as Array<keyof LeemageTimeouts>) {
    const override = overrides[name];
    if (override === undefined) continue;
    if (name === "putMinBitsPerSecond") {
      if (!Number.isSafeInteger(override) || override <= 0) {
        throw new Error("putMinBitsPerSecond는 양의 정수여야 합니다.");
      }
    } else {
      validateTimeout(override);
    }
    settings[name] = override;
  }
  if (settings.putMinMs > settings.putMaxMs) {
    if (overrides.putMinMs !== undefined && overrides.putMaxMs !== undefined) {
      throw new Error("putMaxMs는 putMinMs 이상이어야 합니다.");
    }
    if (overrides.putMinMs === undefined) settings.putMinMs = settings.putMaxMs;
    else settings.putMaxMs = settings.putMinMs;
  }
  return settings;
}

export function getBulkConfirmTimeout(count: number, timeouts: LeemageTimeouts): number {
  if (count <= 50) return timeouts.bulkConfirmSmallMs;
  if (count <= 200) return timeouts.bulkConfirmMediumMs;
  return timeouts.bulkConfirmLargeMs;
}

export function getPutTimeout(bytes: number, timeouts: LeemageTimeouts): number {
  const transferMs = Math.ceil(bytes * 8_000 / timeouts.putMinBitsPerSecond);
  return Math.min(timeouts.putMaxMs, Math.max(timeouts.putMinMs, transferMs + timeouts.putGraceMs));
}

export async function withDeadline<T>(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  timeoutMessage: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  validateTimeout(timeoutMs);
  const controller = new AbortController();
  let timeout = false;
  const cancel = () => controller.abort();
  if (callerSignal?.aborted) throw new NetworkError("요청이 취소되었습니다.");

  let rejectAbort!: (error: NetworkError) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  const onAbort = () => rejectAbort(
    new NetworkError(timeout ? timeoutMessage : "요청이 취소되었습니다."),
  );
  callerSignal?.addEventListener("abort", cancel, { once: true });
  controller.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timeout = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await Promise.race([aborted, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", cancel);
    controller.signal.removeEventListener("abort", onAbort);
  }
}

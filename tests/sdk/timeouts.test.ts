import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LeemageClient } from "@/packages/sdk/src/client";
import { NetworkError } from "@/packages/sdk/src/errors";
import { parseRetryAfterSeconds } from "@/packages/sdk/src/utils/fetch";

const clientOptions = { apiKey: "test", baseUrl: "https://api.test" };
const url = "https://upload.test/signed";
const buffer = new ArrayBuffer(1);
const file = {
  name: "image.png",
  type: "image/png",
  size: 1,
  arrayBuffer: async () => buffer,
};
const fetchMock = vi.fn();
const timeoutError = { name: "NetworkError", message: expect.stringContaining("시간이 초과") };

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  fetchMock.mockImplementation(() => new Promise(() => undefined));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("uses the API environment timeout through the response body", async () => {
  vi.stubEnv("LEEMAGE_SDK_API_TIMEOUT_MS", "35");
  const body = vi.fn(() => new Promise<string>(() => undefined));
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: body,
  });

  const client = new LeemageClient(clientOptions);
  const done = expect(client.projects.list()).rejects.toMatchObject(timeoutError);
  await vi.advanceTimersByTimeAsync(34);
  const signal = fetchMock.mock.calls[0][1].signal as AbortSignal;
  expect(body).toHaveBeenCalledOnce();
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  await done;
});

it.each([[50, 45_000], [51, 90_000], [200, 90_000], [201, 180_000], [500, 180_000]])(
  "applies the bulk confirm default for %i items",
  async (count, timeout) => {
    const client = new LeemageClient(clientOptions);
    const items = Array.from({ length: count }, (_, index) => ({ fileId: String(index) }));
    const done = expect(client.files.bulkConfirm("p", { items })).rejects.toMatchObject(timeoutError);
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    await done;
  },
);

it("uses the bulk confirm environment value and permits an explicit request override", async () => {
  vi.stubEnv("LEEMAGE_SDK_BULK_CONFIRM_LARGE_TIMEOUT_MS", "41");
  const client = new LeemageClient(clientOptions);
  const items = Array.from({ length: 201 }, (_, index) => ({ fileId: String(index) }));
  const env = expect(client.files.bulkConfirm("p", { items })).rejects.toMatchObject(timeoutError);
  const legacyClient = new LeemageClient({ ...clientOptions, timeout: 20 });
  const explicit = expect(legacyClient.files.bulkConfirm("p", { items }, { timeout: 55 }))
    .rejects.toMatchObject(timeoutError);

  await vi.advanceTimersByTimeAsync(41);
  await env;
  expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(14);
  await explicit;
});

it("bounds SDK PUT with an environment-based minimum and caps the file-size budget", async () => {
  vi.stubEnv("LEEMAGE_SDK_PUT_MIN_TIMEOUT_MS", "10");
  vi.stubEnv("LEEMAGE_SDK_PUT_MAX_TIMEOUT_MS", "200");
  vi.stubEnv("LEEMAGE_SDK_PUT_GRACE_MS", "1");
  const client = new LeemageClient(clientOptions);
  const small = expect(client.files.putUpload(url, file)).rejects.toMatchObject(timeoutError);
  const big = expect(client.files.putUpload(url, { ...file, size: 50 * 1024 * 1024 }))
    .rejects.toMatchObject(timeoutError);
  await vi.advanceTimersByTimeAsync(10);
  await small;
  expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(190);
  await big;
});

it("can cancel PUT before reading the file and refuses expired URLs", async () => {
  const client = new LeemageClient(clientOptions);
  const controller = new AbortController();
  controller.abort();
  const read = vi.fn(file.arrayBuffer);

  await expect(client.files.putUpload(url, { ...file, arrayBuffer: read }, { signal: controller.signal }))
    .rejects.toThrow("요청이 취소되었습니다.");
  expect(read).not.toHaveBeenCalled();

  await expect(client.files.putUpload(url, file, { expiresAt: new Date(Date.now() - 1).toISOString() }))
    .rejects.toThrow("업로드 URL이 만료되었습니다.");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("resets the browser PUT idle timer only when upload bytes advance", async () => {
  class TestXHR {
    static instance?: TestXHR;
    upload: { onprogress?: (event: { loaded: number; total: number; lengthComputable: boolean }) => void } = {};
    open = vi.fn();
    setRequestHeader = vi.fn();
    send = vi.fn();
    abort = vi.fn();

    constructor() {
      TestXHR.instance = this;
    }
  }
  vi.stubGlobal("XMLHttpRequest", TestXHR);
  vi.stubEnv("LEEMAGE_SDK_PUT_IDLE_TIMEOUT_MS", "60");
  const client = new LeemageClient(clientOptions);
  const onProgress = vi.fn();
  const done = expect(client.files.putUpload(url, file, { onProgress })).rejects.toBeInstanceOf(NetworkError);
  await vi.advanceTimersByTimeAsync(50);
  const xhr = TestXHR.instance!;
  xhr.upload.onprogress?.({ loaded: 25, total: 100, lengthComputable: true });
  expect(onProgress).toHaveBeenCalledWith(25);
  await vi.advanceTimersByTimeAsync(40);
  xhr.upload.onprogress?.({ loaded: 25, total: 100, lengthComputable: true });
  await vi.advanceTimersByTimeAsync(19);
  expect(xhr.abort).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(xhr.abort).toHaveBeenCalledOnce();
  await done;
  expect(fetchMock).not.toHaveBeenCalled();
});

it("interprets Retry-After as seconds or a date", async () => {
  vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
  const date = "Wed, 02 Dec 2026 12:01:00 GMT";
  expect(parseRetryAfterSeconds(date)).toBe(60);
  expect(parseRetryAfterSeconds("15")).toBe(15);
  fetchMock.mockResolvedValue(new Response(null, { status: 429, headers: { "Retry-After": date } }));
  await expect(new LeemageClient(clientOptions).files.putUpload(url, file))
    .rejects.toMatchObject({ name: "RateLimitError", retryAfter: 60 });
});

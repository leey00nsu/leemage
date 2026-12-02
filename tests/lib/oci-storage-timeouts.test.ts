import { afterEach, expect, it, vi } from "vitest";
import { readStorageTimeouts } from "@/lib/config/storage-timeouts";

const mocks = vi.hoisted(() => ({
  options: undefined as { timeout: number; signal?: AbortSignal } | undefined,
}));

vi.mock("oci-objectstorage", () => ({
  ObjectStorageClient: class {
    constructor(_auth: unknown, configuration: { httpOptions: typeof mocks.options }) {
      mocks.options = configuration.httpOptions;
    }
  },
}));

vi.mock("oci-common", () => ({
  SimpleAuthenticationDetailsProvider: class {},
  Region: { fromRegionId: vi.fn() },
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

it("reads provider and URL settings from the server environment", () => {
  expect(readStorageTimeouts({
    LEEMAGE_R2_CONNECT_TIMEOUT_MS: "7200",
    LEEMAGE_OCI_REQUEST_TIMEOUT_MS: "35000",
    LEEMAGE_OCI_PUT_MAX_TIMEOUT_MS: "200000",
    LEEMAGE_OCI_PUT_MIN_TIMEOUT_MS: "bad",
    LEEMAGE_UPLOAD_URL_TTL_SECONDS: "1800",
  })).toMatchObject({
    r2ConnectMs: 7200,
    ociRequestMs: 35000,
    ociPutMinMs: 120000,
    ociPutMaxMs: 200000,
    uploadUrlTtlSeconds: 1800,
  });
});

it("keeps the computed OCI PUT deadline scoped to each upload", async () => {
  for (const name of [
    "OCI_TENANCY_OCID", "OCI_USER_OCID", "OCI_FINGERPRINT",
    "OCI_PRIVATE_KEY_CONTENT", "OCI_REGION", "OCI_NAMESPACE", "OCI_BUCKET_NAME",
  ]) {
    vi.stubEnv(name, "test");
  }
  vi.stubEnv("OCI_PRIVATE_KEY_PATH", "");
  const { getObjectStorageClient, withOciUploadTimeout } = await import("@/lib/oci");
  const { getOciPutTimeoutMs, storageTimeouts } = await import("@/lib/config/storage-timeouts");
  expect(getObjectStorageClient()).toBeTruthy();
  const options = mocks.options!;
  const observed = async (bytes: number) => withOciUploadTimeout(bytes, async () => {
    const before = options.signal;
    await Promise.resolve();
    expect(options.signal).toBe(before);
    return { timeout: options.timeout, signal: before };
  });

  const large = 50 * 1024 * 1024;
  const both = Promise.all([observed(100), observed(large)]);
  expect(options.timeout).toBe(storageTimeouts.ociRequestMs);
  expect(options.signal).toBeUndefined();
  const [small, big] = await both;
  expect(small.timeout).toBe(getOciPutTimeoutMs(100));
  expect(big.timeout).toBe(getOciPutTimeoutMs(large));
  expect(small.signal).toBeInstanceOf(AbortSignal);
  expect(big.signal).toBeInstanceOf(AbortSignal);
  expect(big.signal).not.toBe(small.signal);
});
